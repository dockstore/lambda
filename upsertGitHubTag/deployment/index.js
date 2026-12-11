"use strict";
const { PutObjectCommand, S3Client } = require("@aws-sdk/client-s3");

const https = require("https");
const http = require("http");
const crypto = require("crypto");
const LAMBDA_USER_AGENT = "DockstoreLambda (NodeJs)";
const DELIVERY_ID_HEADER = "X-GitHub-Delivery";
const client = new S3Client({});

// Verification function to check if it is actually GitHub who is POSTing here
const verifyGitHub = (req, payload) => {
  const userAgent = req["user-agent"];
  if (!userAgent?.includes("GitHub-Hookshot")) {
    return false;
  }
  const theirSignature = req["X-Hub-Signature"];
  if (typeof theirSignature !== "string") {
    return false;
  }
  // Compare their hmac signature to our hmac signature
  // (hmac = hash-based message authentication code)
  const secret = process.env.SECRET_TOKEN;
  const ourSignature = `sha1=${crypto
    .createHmac("sha1", secret)
    .update(payload)
    .digest("hex")}`;
  const theirBuffer = Buffer.from(theirSignature);
  const ourBuffer = Buffer.from(ourSignature);
  // timingSafeEqual throws if the lengths differ
  return (
    theirBuffer.length === ourBuffer.length &&
    crypto.timingSafeEqual(theirBuffer, ourBuffer)
  );
};

function getProtocol(url) {
  return url.protocol === "http:" ? http : https;
}

// Sends a request and resolves with the status of the response once it has been fully read.
// If useBodyAsMessage is true and the response is text/plain, the status message is the body of the response.
function sendRequest(requestUrl, options, body, useBodyAsMessage) {
  return new Promise((resolve, reject) => {
    const req = getProtocol(requestUrl).request(requestUrl, options, (res) => {
      let bodyString = "";

      res.on("data", function (chunk) {
        bodyString += chunk.toString();
      });

      // Without these, a connection that drops mid-response would leave the promise pending forever
      res.on("error", reject);
      res.on("close", function () {
        if (!res.complete) {
          reject(
            new Error("Connection closed before the response was complete")
          );
        }
      });

      res.on("end", function () {
        // If content-type is text/plain, the body contains the message, else the message is found in the JSON object
        const contentType = res.headers["content-type"];
        const responseMessage =
          useBodyAsMessage && contentType?.includes("text/plain")
            ? bodyString
            : res.statusMessage;
        resolve({
          statusCode: res.statusCode,
          statusMessage: responseMessage,
        });
      });
    });
    req.on("error", reject);
    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

// Makes a POST request to the given path
function postEndpoint(path, postBody, deliveryId) {
  console.log("POST " + path);
  console.log(postBody);

  return sendRequest(
    new URL(path),
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + process.env.DOCKSTORE_TOKEN,
        "User-Agent": LAMBDA_USER_AGENT,
        "X-GitHub-Delivery": deliveryId,
      },
    },
    JSON.stringify(postBody),
    true
  );
}

// Makes a DELETE request to the given path
function deleteEndpoint(
  path,
  repository,
  reference,
  username,
  installationId,
  deliveryId
) {
  console.log("DELETE " + path);

  const urlWithParams = new URL(path);
  urlWithParams.searchParams.append("gitReference", reference);
  urlWithParams.searchParams.append("repository", repository);
  urlWithParams.searchParams.append("username", username);
  urlWithParams.searchParams.append("installationId", installationId);

  return sendRequest(
    urlWithParams,
    {
      method: "DELETE",
      headers: {
        Authorization: "Bearer " + process.env.DOCKSTORE_TOKEN,
        "User-Agent": LAMBDA_USER_AGENT,
        "X-GitHub-Delivery": deliveryId,
      },
    },
    undefined,
    false
  );
}

async function handleReleaseEvent(githubEventType, body, deliveryId, path) {
  console.log("Valid release event ", deliveryId);
  const fullPath = path + "workflows/github/taggedrelease";
  await logPayloadToS3(githubEventType, body, deliveryId);
  const response = await postEndpoint(fullPath, body, deliveryId);
  handleResponse(response, "");
}

async function handleInstallationEvent(
  githubEventType,
  body,
  deliveryId,
  path
) {
  // The installation_repositories event contains information about both additions and removals.
  console.log("Valid installation event ", deliveryId);

  await logPayloadToS3(githubEventType, body, deliveryId); //upload event to S3

  const response = await postEndpoint(
    path + "workflows/github/install",
    body,
    deliveryId
  );
  const added = body.action === "added";
  // The webservice has already been told at this point, so a missing list must not fail the event
  const repositories = (
    (added ? body.repositories_added : body.repositories_removed) ?? []
  ).map((repo) => repo.full_name);
  const successMessage = `The GitHub app was successfully ${
    added ? "installed" : "uninstalled"
  } on repositories ${repositories}`;
  handleResponse(response, successMessage);
}

async function handlePushEvent(githubEventType, body, deliveryId, path) {
  /**
   * We only handle push events, of which there are many subtypes. Unfortunately, the only way to differentiate between them is to look
   * for expected fields. There are no enums for push events subtypes.
   *
   * If an event is deemed not supported, we will return a success and print a message saying the event is not supported.
   */
  if (
    ["repository", "ref", "created", "deleted", "pusher"].some(
      (str) => !(str in body)
    )
  ) {
    console.log("Event is not supported");
    return {
      statusCode: 200,
      body: "Currently, this lambda does not support this event type from GitHub.",
    };
  }

  // A push has been made for some repository (ignore pushes that are deletes)
  if (!body.deleted) {
    console.log("Valid push event ", deliveryId);
    await logPayloadToS3(githubEventType, body, deliveryId); //upload event to S3

    const repository = body.repository.full_name;
    const gitReference = body.ref;
    const response = await postEndpoint(
      path + "workflows/github/release",
      body,
      deliveryId
    );
    const successMessage =
      "The associated entries on Dockstore for repository " +
      repository +
      " with version " +
      gitReference +
      " have been updated";
    handleResponse(response, successMessage);
  } else {
    console.log("Valid push event (delete) ", deliveryId);
    await logPayloadToS3(githubEventType, body, deliveryId); //upload event to S3

    const repository = body.repository.full_name;
    const gitReference = body.ref;
    const response = await deleteEndpoint(
      path + "workflows/github",
      repository,
      gitReference,
      body.sender.login,
      body.installation.id,
      deliveryId
    );
    const successMessage =
      "The associated versions on Dockstore for repository " +
      repository +
      " with version " +
      gitReference +
      " have been deleted";
    handleResponse(response, successMessage);
  }
}

// Performs an action based on the event type (action).
// Returns normally when the event was handled or should not be retried, and throws when Lambda should retry
async function processEvent(event) {
  // Usually returns array of records, however it is fixed to only return 1 record
  console.log(JSON.stringify(event));
  var loneEvent = event.Records[0];
  var requestBody = JSON.parse(loneEvent.body);

  // Print SQS message ID or null or undefined
  const messageId = loneEvent.messageId;
  const messageText = `message ID is: ${messageId}`;
  console.log(messageText);

  // The payload is encoded in base64
  const buff = Buffer.from(requestBody.payload, "base64");
  const bodyDecoded = buff.toString("utf8");
  const body = JSON.parse(bodyDecoded);

  if (!verifyGitHub(requestBody, bodyDecoded)) {
    console.log("GitHub could not be verified");
    console.log("GitHub Payload");
    console.log(JSON.stringify(body));
    return {
      statusCode: 403,
      body: "something is wrong, github secret does not match",
    };
  } else {
    console.log("GitHub is verified");
  }

  var path = process.env.API_URL;

  var deliveryId;
  if (requestBody[DELIVERY_ID_HEADER]) {
    deliveryId = requestBody[DELIVERY_ID_HEADER];
  } else {
    // TODO: remove this after 1.15.
    // This was added because there's a small period of time during the 1.15 deploy where the header isn't available
    console.log(
      "Could not retrieve X-GitHub-Delivery header, generating a random UUID"
    );
    deliveryId = crypto.randomUUID();
  }

  console.log("X-GitHub-Delivery: " + deliveryId);
  var githubEventType = requestBody["X-GitHub-Event"];
  if (githubEventType === "installation_repositories") {
    await handleInstallationEvent(githubEventType, body, deliveryId, path);
  } else if (githubEventType === "push") {
    return handlePushEvent(githubEventType, body, deliveryId, path);
  } else if (githubEventType === "release") {
    await handleReleaseEvent(githubEventType, body, deliveryId, path);
  } else {
    console.log("Event " + githubEventType + " is not supported", deliveryId);
    return {
      statusCode: 200,
      body:
        "Currently, this lambda does not support the event type" +
        githubEventType +
        " from GitHub.",
    };
  }
}

// Failing to log the payload must not fail the event, so errors are only logged
async function logPayloadToS3(eventType, body, deliveryId) {
  // If bucket name is not null (had to put this for the integration test)
  if (process.env.BUCKET_NAME) {
    const date = new Date();
    const uploadYear = date.getFullYear();
    const uploadMonth = (date.getMonth() + 1).toString().padStart(2, "0"); // ex. get 05 instead of 5 for May
    const uploadDate = date.getDate().toString().padStart(2, "0"); // ex. get 05 instead of 5 for the 5th date
    const uploadHour = date.getHours().toString().padStart(2, "0"); // ex. get 05 instead of 5 for the 5th hour
    const bucketPath = `${uploadYear}-${uploadMonth}-${uploadDate}/${uploadHour}/${deliveryId}`;

    const fullPayload = {};
    fullPayload["eventType"] = eventType;
    fullPayload["body"] = body;

    const command = new PutObjectCommand({
      Bucket: process.env.BUCKET_NAME,
      Key: bucketPath,
      Body: JSON.stringify(fullPayload),
      ContentType: "application/json",
    });
    try {
      const response = await client.send(command);
      console.log(
        "Successfully uploaded payload to bucket. DeliveryID: ",
        deliveryId,
        response
      );
    } catch (err) {
      console.error(
        "Error uploading payload to bucket. DeliveryID: ",
        deliveryId,
        err
      );
    }
  }
}

// Handle response from Dockstore webservice. Throws if the call should be retried
function handleResponse(response, successMessage) {
  console.log(response);
  if (response.statusCode < 400) {
    console.info(successMessage);
  } else if (response.statusCode < 500) {
    // Client error, don't retry
    console.info(
      `Error handling GitHub webhook, will not retry: ${response.statusCode} - ${response.statusMessage}`
    );
  } else {
    // Server error, retry
    console.info("Server error, retrying call");
    throw new Error(
      `Server error from Dockstore: ${response.statusCode} - ${response.statusMessage}`
    );
  }
}

module.exports.handler = async (event) => {
  return processEvent(event);
};

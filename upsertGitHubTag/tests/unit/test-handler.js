"use strict";

const crypto = require("crypto");
const https = require("https");
const { EventEmitter } = require("events");
const { S3Client } = require("@aws-sdk/client-s3");
const app = require("../../deployment/index.js");

const SECRET = "test-secret";
const API_URL = "https://dockstore.test/api/";
const DELIVERY_ID = "delivery-1";

// Invokes the handler and reports how it finished.
// error is set when the handler asks Lambda to retry, by rejecting.
async function invoke(event) {
  try {
    return { error: null, result: await app.handler(event, {}) };
  } catch (error) {
    return { error };
  }
}

function sign(payload, secret = SECRET) {
  return `sha1=${crypto
    .createHmac("sha1", secret)
    .update(payload)
    .digest("hex")}`;
}

// Builds the SQS event that API Gateway puts on the queue
function sqsEvent(githubEventType, body, overrides = {}) {
  const payload = JSON.stringify(body);
  const requestBody = {
    payload: Buffer.from(payload).toString("base64"),
    "user-agent": "GitHub-Hookshot/abc123",
    "X-Hub-Signature": sign(payload),
    "X-GitHub-Event": githubEventType,
    "X-GitHub-Delivery": DELIVERY_ID,
    ...overrides,
  };
  return {
    Records: [{ messageId: "message-1", body: JSON.stringify(requestBody) }],
  };
}

const pushBody = {
  repository: { full_name: "dockstore/test" },
  ref: "refs/heads/main",
  created: false,
  deleted: false,
  pusher: { name: "someone" },
};

// Replaces https.request, recording the calls and answering with the given response
function stubWebservice(statusCode, statusMessage = "OK", headers = {}) {
  const calls = [];
  spyOn(https, "request").and.callFake((url, options, onResponse) => {
    const call = {
      url,
      method: options.method,
      headers: options.headers,
      written: [],
    };
    calls.push(call);
    return {
      on: () => {},
      write: (chunk) => call.written.push(chunk),
      end: () => {
        const res = new EventEmitter();
        res.statusCode = statusCode;
        res.statusMessage = statusMessage;
        res.headers = headers;
        onResponse(res);
        res.emit("data", Buffer.from("response body"));
        res.emit("end");
      },
    };
  });
  return calls;
}

// Replaces https.request with a response that is cut off before it is complete
function stubDroppedResponse() {
  spyOn(https, "request").and.callFake((url, options, onResponse) => ({
    on: () => {},
    write: () => {},
    end: () => {
      const res = new EventEmitter();
      res.statusCode = 200;
      res.headers = {};
      onResponse(res);
      res.emit("data", Buffer.from("partial"));
      res.complete = false;
      res.emit("close");
    },
  }));
}

// Replaces https.request with a request that fails to connect
function stubNetworkError() {
  spyOn(https, "request").and.callFake(() => {
    let onError;
    return {
      on: (event, listener) => {
        if (event === "error") {
          onError = listener;
        }
      },
      write: () => {},
      end: () => onError(new Error("connect ECONNREFUSED")),
    };
  });
}

describe("upsertGitHubTag handler", () => {
  let savedEnv;

  beforeEach(() => {
    savedEnv = { ...process.env };
    process.env.SECRET_TOKEN = SECRET;
    process.env.API_URL = API_URL;
    process.env.DOCKSTORE_TOKEN = "dockstore-token";
    delete process.env.BUCKET_NAME;
    // The handler logs the whole event
    ["log", "info", "error"].forEach((name) => spyOn(console, name));
  });

  afterEach(() => {
    // Restore in place, because replacing process.env would leak a plain object into other specs
    Object.keys(process.env).forEach((key) => {
      if (!(key in savedEnv)) {
        delete process.env[key];
      }
    });
    Object.assign(process.env, savedEnv);
  });

  describe("push events", () => {
    it("posts to the release endpoint and succeeds", async () => {
      const calls = stubWebservice(200);
      const { error } = await invoke(sqsEvent("push", pushBody));
      expect(error).toBeNull();
      expect(calls.length).toBe(1);
      expect(calls[0].method).toBe("POST");
      expect(calls[0].url.href).toBe(API_URL + "workflows/github/release");
      expect(calls[0].headers.Authorization).toBe("Bearer dockstore-token");
      expect(calls[0].headers["X-GitHub-Delivery"]).toBe(DELIVERY_ID);
      expect(JSON.parse(calls[0].written.join(""))).toEqual(pushBody);
    });

    it("does not retry when the webservice returns a client error", async () => {
      stubWebservice(400, "Bad Request");
      const { error } = await invoke(sqsEvent("push", pushBody));
      expect(error).toBeNull();
    });

    it("asks for a retry when the webservice returns a server error", async () => {
      stubWebservice(503, "Service Unavailable");
      const { error } = await invoke(sqsEvent("push", pushBody));
      expect(error).toBeTruthy();
    });

    it("asks for a retry when the connection drops during the response", async () => {
      stubDroppedResponse();
      const { error } = await invoke(sqsEvent("push", pushBody));
      expect(error).toBeTruthy();
    });

    it("asks for a retry when the webservice cannot be reached", async () => {
      stubNetworkError();
      const { error } = await invoke(sqsEvent("push", pushBody));
      expect(error).toBeTruthy();
    });

    it("sends a delete request with query parameters for a branch deletion", async () => {
      const calls = stubWebservice(200);
      const body = {
        ...pushBody,
        deleted: true,
        sender: { login: "someone" },
        installation: { id: 42 },
      };
      const { error } = await invoke(sqsEvent("push", body));
      expect(error).toBeNull();
      expect(calls.length).toBe(1);
      expect(calls[0].method).toBe("DELETE");
      expect(calls[0].url.pathname).toBe("/api/workflows/github");
      const query = calls[0].url.searchParams;
      expect(query.get("gitReference")).toBe("refs/heads/main");
      expect(query.get("repository")).toBe("dockstore/test");
      expect(query.get("username")).toBe("someone");
      expect(query.get("installationId")).toBe("42");
    });

    it("succeeds without calling the webservice for an unsupported push subtype", async () => {
      const calls = stubWebservice(200);
      const { error, result } = await invoke(
        sqsEvent("push", { repository: pushBody.repository })
      );
      expect(error).toBeNull();
      expect(result.statusCode).toBe(200);
      expect(calls.length).toBe(0);
    });
  });

  describe("other events", () => {
    it("posts release events to the tagged release endpoint", async () => {
      const calls = stubWebservice(200);
      const { error } = await invoke(
        sqsEvent("release", { action: "published" })
      );
      expect(error).toBeNull();
      expect(calls[0].url.href).toBe(
        API_URL + "workflows/github/taggedrelease"
      );
    });

    it("posts installation events to the install endpoint", async () => {
      const calls = stubWebservice(200);
      const body = {
        action: "added",
        repositories_added: [{ full_name: "dockstore/test" }],
      };
      const { error } = await invoke(
        sqsEvent("installation_repositories", body)
      );
      expect(error).toBeNull();
      expect(calls[0].url.href).toBe(API_URL + "workflows/github/install");
    });

    it("does not retry an installation event without a repository list", async () => {
      // A retry would send the webservice the same event again
      const calls = stubWebservice(200);
      const { error } = await invoke(
        sqsEvent("installation_repositories", { action: "removed" })
      );
      expect(error).toBeNull();
      expect(calls.length).toBe(1);
    });

    it("handles removed repositories", async () => {
      const calls = stubWebservice(200);
      const body = {
        action: "removed",
        repositories_removed: [{ full_name: "dockstore/test" }],
      };
      const { error } = await invoke(
        sqsEvent("installation_repositories", body)
      );
      expect(error).toBeNull();
      expect(calls.length).toBe(1);
    });

    it("succeeds without calling the webservice for an unsupported event type", async () => {
      const calls = stubWebservice(200);
      const { error, result } = await invoke(sqsEvent("star", {}));
      expect(error).toBeNull();
      expect(result.statusCode).toBe(200);
      expect(calls.length).toBe(0);
    });

    it("generates a delivery id when the header is missing", async () => {
      const calls = stubWebservice(200);
      const event = sqsEvent("push", pushBody, {
        "X-GitHub-Delivery": undefined,
      });
      const { error } = await invoke(event);
      expect(error).toBeNull();
      const deliveryId = calls[0].headers["X-GitHub-Delivery"];
      expect(deliveryId).toMatch(/^[0-9a-f-]{36}$/);
    });
  });

  describe("verification", () => {
    it("rejects a payload with the wrong signature, without retrying", async () => {
      const calls = stubWebservice(200);
      const payload = JSON.stringify(pushBody);
      const event = sqsEvent("push", pushBody, {
        "X-Hub-Signature": sign(payload, "another-secret"),
      });
      const { error, result } = await invoke(event);
      expect(error).toBeNull();
      expect(result.statusCode).toBe(403);
      expect(calls.length).toBe(0);
    });

    it("rejects a signature of a different length, without retrying", async () => {
      const calls = stubWebservice(200);
      const event = sqsEvent("push", pushBody, {
        "X-Hub-Signature": "sha1=abc",
      });
      const { error, result } = await invoke(event);
      expect(error).toBeNull();
      expect(result.statusCode).toBe(403);
      expect(calls.length).toBe(0);
    });

    it("rejects a payload without a signature, without retrying", async () => {
      const calls = stubWebservice(200);
      const event = sqsEvent("push", pushBody, {
        "X-Hub-Signature": undefined,
      });
      const { error, result } = await invoke(event);
      expect(error).toBeNull();
      expect(result.statusCode).toBe(403);
      expect(calls.length).toBe(0);
    });

    it("rejects a payload without a user agent, without retrying", async () => {
      const calls = stubWebservice(200);
      const event = sqsEvent("push", pushBody, { "user-agent": undefined });
      const { error, result } = await invoke(event);
      expect(error).toBeNull();
      expect(result.statusCode).toBe(403);
      expect(calls.length).toBe(0);
    });

    it("rejects a payload that does not come from GitHub, without retrying", async () => {
      const calls = stubWebservice(200);
      const event = sqsEvent("push", pushBody, { "user-agent": "curl/8.0" });
      const { error, result } = await invoke(event);
      expect(error).toBeNull();
      expect(result.statusCode).toBe(403);
      expect(calls.length).toBe(0);
    });
  });

  describe("payload logging", () => {
    it("writes the payload to S3 when a bucket is configured", async () => {
      process.env.BUCKET_NAME = "payload-bucket";
      const send = spyOn(S3Client.prototype, "send").and.resolveTo({});
      stubWebservice(200);
      const { error } = await invoke(sqsEvent("push", pushBody));
      expect(error).toBeNull();
      expect(send).toHaveBeenCalledTimes(1);
      const input = send.calls.mostRecent().args[0].input;
      expect(input.Bucket).toBe("payload-bucket");
      expect(input.Key).toMatch(
        new RegExp(`^\\d{4}-\\d{2}-\\d{2}/\\d{2}/${DELIVERY_ID}$`)
      );
      expect(JSON.parse(input.Body)).toEqual({
        eventType: "push",
        body: pushBody,
      });
    });

    it("still handles the event when writing to S3 fails", async () => {
      process.env.BUCKET_NAME = "payload-bucket";
      spyOn(S3Client.prototype, "send").and.rejectWith(
        new Error("Access Denied")
      );
      const calls = stubWebservice(200);
      const { error } = await invoke(sqsEvent("push", pushBody));
      expect(error).toBeNull();
      expect(calls.length).toBe(1);
    });

    it("waits for the S3 write to finish before returning", async () => {
      process.env.BUCKET_NAME = "payload-bucket";
      let written = false;
      spyOn(S3Client.prototype, "send").and.callFake(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        written = true;
        return {};
      });
      stubWebservice(200);
      await invoke(sqsEvent("push", pushBody));
      expect(written).toBe(true);
    });

    it("does not touch S3 when no bucket is configured", async () => {
      const send = spyOn(S3Client.prototype, "send").and.resolveTo({});
      stubWebservice(200);
      await invoke(sqsEvent("push", pushBody));
      expect(send).not.toHaveBeenCalled();
    });
  });
});

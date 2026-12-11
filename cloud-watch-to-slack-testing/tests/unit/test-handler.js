"use strict";

const https = require("https");
const { EventEmitter } = require("events");
const { EC2Client } = require("@aws-sdk/client-ec2");

const HANDLER_PATH = "../../deployment/index.js";
const HOOK_URL = "https://hooks.slack.test/services/abc123";
const TEST_ENV = {
  hookUrl: HOOK_URL,
  slackChannel: "#default-channel",
  dockstoreEnvironment: "test",
  snsTopicToSlackChannel: JSON.stringify({ "high-priority": "#alerts" }),
};

// The function reads its configuration when the module loads, so load a fresh copy for each test
function loadHandler(env = TEST_ENV) {
  Object.keys(TEST_ENV).forEach((key) => delete process.env[key]);
  Object.assign(process.env, env);
  delete require.cache[require.resolve(HANDLER_PATH)];
  return require(HANDLER_PATH).handler;
}

// Invokes the handler and reports how it finished.
// error is set when the handler asks Lambda to retry, by rejecting.
async function invoke(handler, event) {
  try {
    return { error: null, result: await handler(event, {}) };
  } catch (error) {
    return { error };
  }
}

function snsEvent(message, topicName = "unmapped-topic") {
  return {
    Records: [
      {
        Sns: {
          Message:
            typeof message === "string" ? message : JSON.stringify(message),
          TopicArn: `arn:aws:sns:us-east-1:123456789012:${topicName}`,
        },
      },
    ],
  };
}

// Replaces https.request, recording the posted Slack messages and answering with the given status
function stubSlack(statusCode = 200, statusMessage = "OK") {
  const posted = [];
  spyOn(https, "request").and.callFake((url, options, onResponse) => {
    let body = "";
    return {
      on: () => {},
      write: (chunk) => (body += chunk),
      end: () => {
        posted.push({ url, options, message: JSON.parse(body) });
        const res = new EventEmitter();
        res.statusCode = statusCode;
        res.statusMessage = statusMessage;
        res.setEncoding = () => {};
        onResponse(res);
        res.emit("data", "ok");
        res.emit("end");
      },
    };
  });
  return posted;
}

describe("cloud-watch-to-slack handler", () => {
  let savedEnv;

  beforeEach(() => {
    savedEnv = { ...process.env };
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

  describe("posting to Slack", () => {
    it("posts to the configured hook with the environment in the user name", async () => {
      const posted = stubSlack();
      const { error } = await invoke(loadHandler(), snsEvent("hello"));
      expect(error).toBeNull();
      expect(posted.length).toBe(1);
      expect(posted[0].url.hostname).toBe("hooks.slack.test");
      expect(posted[0].url.pathname).toBe("/services/abc123");
      expect(posted[0].options.method).toBe("POST");
      expect(posted[0].message.username).toBe("Dockstore test Notification");
    });

    it("uses the default channel when the topic is not mapped", async () => {
      const posted = stubSlack();
      await invoke(loadHandler(), snsEvent("hello"));
      expect(posted[0].message.channel).toBe("#default-channel");
    });

    it("uses the channel mapped to the topic", async () => {
      const posted = stubSlack();
      await invoke(loadHandler(), snsEvent("hello", "high-priority"));
      expect(posted[0].message.channel).toBe("#alerts");
    });

    it("does not retry when Slack returns a client error", async () => {
      stubSlack(404, "Not Found");
      const { error } = await invoke(loadHandler(), snsEvent("hello"));
      expect(error).toBeNull();
    });

    it("asks for a retry when Slack returns a server error", async () => {
      stubSlack(500, "Internal Server Error");
      const { error } = await invoke(loadHandler(), snsEvent("hello"));
      expect(error).toBeTruthy();
    });

    it("asks for a retry when the connection drops during the response", async () => {
      spyOn(https, "request").and.callFake((url, options, onResponse) => ({
        on: () => {},
        write: () => {},
        end: () => {
          const res = new EventEmitter();
          res.statusCode = 200;
          res.setEncoding = () => {};
          onResponse(res);
          res.emit("data", "partial");
          res.complete = false;
          res.emit("close");
        },
      }));
      const { error } = await invoke(loadHandler(), snsEvent("hello"));
      expect(error).toBeTruthy();
    });

    it("asks for a retry when Slack cannot be reached", async () => {
      spyOn(https, "request").and.callFake(() => {
        let onError;
        return {
          on: (event, listener) => {
            if (event === "error") {
              onError = listener;
            }
          },
          write: () => {},
          end: () => onError(new Error("getaddrinfo ENOTFOUND")),
        };
      });
      const { error } = await invoke(loadHandler(), snsEvent("hello"));
      expect(error).toBeTruthy();
    });

    it("fails when the hook URL is not set", async () => {
      const posted = stubSlack();
      const handler = loadHandler({ ...TEST_ENV, hookUrl: "" });
      const { error } = await invoke(handler, snsEvent("hello"));
      expect(error).toBeTruthy();
      expect(posted.length).toBe(0);
    });
  });

  describe("message text", () => {
    const textFor = async (message) => {
      const posted = stubSlack();
      const { error } = await invoke(loadHandler(), snsEvent(message));
      expect(error).toBeNull();
      expect(posted.length).toBe(1);
      return posted[0].message.text;
    };

    it("passes plain text through", async () => {
      expect(await textFor("just some text")).toBe("just some text");
    });

    it("describes a CloudWatch alarm", async () => {
      const text = await textFor({
        AlarmName: "cpu-high",
        NewStateValue: "ALARM",
        NewStateReason: "Threshold crossed",
      });
      expect(text).toBe("cpu-high state is now ALARM: Threshold crossed");
    });

    it("describes an EventBridge CloudWatch alarm", async () => {
      const text = await textFor({
        source: "aws.cloudwatch",
        detail: {
          alarmName: "disk-full",
          state: { value: "ALARM", reason: "Out of space" },
        },
      });
      expect(text).toBe("disk-full state is now ALARM: Out of space");
    });

    it("describes an AWS Config change", async () => {
      const text = await textFor({
        source: "aws.config",
        detail: {
          configRuleName: "encrypted-volumes",
          newEvaluationResult: { complianceType: "NON_COMPLIANT" },
          resourceId: "vol-1",
        },
      });
      expect(text).toBe(
        "encrypted-volumes state is now NON_COMPLIANT for vol-1"
      );
    });

    it("describes a GuardDuty finding", async () => {
      const text = await textFor({
        source: "aws.guardduty",
        region: "us-east-1",
        detail: { description: "Something suspicious" },
      });
      expect(text).toBe(
        "A GuardDuty Finding was reported on Dockstore test in region: us-east-1. The description is: Something suspicious"
      );
    });

    it("passes through a message from the deployer", async () => {
      const text = await textFor({
        source: "dockstore.deployer",
        message: "Deploy finished",
      });
      expect(text).toBe("Deploy finished");
    });

    it("describes S3 activity", async () => {
      const text = await textFor({
        source: "aws.s3",
        detail: {
          userIdentity: { userName: "someone" },
          eventName: "PutBucketPolicy",
          awsRegion: "us-east-1",
          requestParameters: { bucketName: "a-bucket" },
        },
      });
      expect(text).toBe(
        "someone generated S3 event PutBucketPolicy from region us-east-1 for bucket a-bucket in Dockstore test"
      );
    });

    it("describes an ECS task state change", async () => {
      const text = await textFor({
        source: "aws.ecs",
        "detail-type": "ECS Task State Change",
        detail: {
          taskArn: "arn:task/1",
          lastStatus: "STOPPED",
          containers: [{ name: "web" }, { name: "worker" }],
          stoppedReason: "Essential container exited",
        },
      });
      expect(text).toBe(
        "Task arn:task/1 is now STOPPED\nContainers: web, worker\nstoppedReason: Essential container exited"
      );
    });

    it("describes an ECS auto scaling event", async () => {
      const text = await textFor({
        source: "aws.ecs",
        "detail-type": "AWS API Call via CloudTrail",
        detail: {
          requestParameters: { service: "webservice", desiredCount: 4 },
          responseElements: { service: { runningCount: 2 } },
        },
      });
      expect(text).toBe(
        "Auto scaling event triggered for ECS service webservice. Desired count of tasks updated from 2 to 4"
      );
    });

    it("describes an SSM event without exposing the account id", async () => {
      const text = await textFor({
        source: "aws.ssm",
        region: "us-east-1",
        detail: {
          eventName: "StartSession",
          sourceIPAddress: "203.0.113.5",
          userIdentity: {
            type: "AssumedRole",
            accountId: "123456789012",
            arn: "arn:aws:sts::123456789012:assumed-role/admin/someone",
          },
        },
      });
      expect(text).toBe(
        "arn:aws:sts::XXXXXXXXXXXX:assumed-role/admin/someone initiated AWS Systems Manager (SSM) event StartSession on Dockstore test in region: us-east-1. Event was initiated from IP 203.0.113.5"
      );
    });

    it("describes a failed sign-in", async () => {
      const text = await textFor({
        source: "aws.signin",
        region: "us-east-1",
        detail: {
          eventName: "ConsoleLogin",
          sourceIPAddress: "203.0.113.5",
          errorCode: "Failed authentication",
          userIdentity: { type: "IAMUser" },
        },
      });
      expect(text).toBe(
        "A user initiated AWS sign-in event ConsoleLogin as IAMUser but received error code: Failed authentication on Dockstore test in region: us-east-1. Event was initiated from IP 203.0.113.5"
      );
    });
  });

  describe("SSM events that target an instance", () => {
    const ssmEvent = {
      source: "aws.ssm",
      region: "us-east-1",
      detail: {
        eventName: "StartSession",
        sourceIPAddress: "203.0.113.5",
        userIdentity: { type: "IAMUser", userName: "someone" },
        requestParameters: { target: "i-0123456789" },
      },
    };

    const describeResult = (tags) => ({
      Reservations: [
        { Instances: [{ InstanceId: "i-0123456789", Tags: tags }] },
      ],
    });

    it("names the instance by its Name tag", async () => {
      const posted = stubSlack();
      spyOn(EC2Client.prototype, "send").and.resolveTo(
        describeResult([
          { Key: "env", Value: "prod" },
          { Key: "Name", Value: "webservice-1" },
        ])
      );
      const { error } = await invoke(loadHandler(), snsEvent(ssmEvent));
      expect(error).toBeNull();
      expect(posted[0].message.text).toContain(
        "to target: webservice-1 (i-0123456789)"
      );
    });

    it("names the instance by id when it has no Name tag", async () => {
      const posted = stubSlack();
      spyOn(EC2Client.prototype, "send").and.resolveTo(
        describeResult([{ Key: "env", Value: "prod" }])
      );
      const { error } = await invoke(loadHandler(), snsEvent(ssmEvent));
      expect(error).toBeNull();
      expect(posted[0].message.text).toContain("to target: i-0123456789");
      expect(posted[0].message.text).not.toContain("(i-0123456789)");
    });

    it("names the instance by id when it has no tags at all", async () => {
      const posted = stubSlack();
      spyOn(EC2Client.prototype, "send").and.resolveTo(
        describeResult(undefined)
      );
      const { error } = await invoke(loadHandler(), snsEvent(ssmEvent));
      expect(error).toBeNull();
      expect(posted[0].message.text).toContain("to target: i-0123456789");
    });

    it("still posts the message, naming the instance by id, when the lookup fails", async () => {
      const posted = stubSlack();
      const describe = spyOn(EC2Client.prototype, "send").and.rejectWith(
        new Error("InvalidInstanceID.NotFound")
      );
      const { error } = await invoke(loadHandler(), snsEvent(ssmEvent));
      expect(error).toBeNull();
      expect(describe).toHaveBeenCalledTimes(1);
      expect(posted.length).toBe(1);
      expect(posted[0].message.text).toContain("to target: i-0123456789");
    });
  });
});

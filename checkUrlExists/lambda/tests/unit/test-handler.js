"use strict";

const ftp = require("basic-ftp");
const app = require("../../index.js");
var event, context;

describe("Tests index", function () {
  beforeEach(function () {
    jasmine.DEFAULT_TIMEOUT_INTERVAL = 60000;
  });
  it("verifies successful response from http", async () => {
    const url = "http://docs.aws.amazon.com/lambda/latest/dg/welcome.html";
    await setupTest(url, true);
  });
  it("verifies successful response from https", async () => {
    const url = "https://www.google.ca";
    await setupTest(url, true);
  });
  it("verifies unsuccessful response", async () => {
    const url =
      "https://this.is.fake.or.private.aws.amazon.com/lambda/latest/dg/welcome.html";
    await setupTest(url, false);
  });
  it("verifies successful response for large file", async () => {
    const url =
      "https://media.githubusercontent.com/media/bioinformatics-ca/bioinformatics-ca.github.io/master/data_sets/HCC1143.normal.21.19M-20M.bam";
    await setupTest(url, true);
  });
  it("verifies successful response from ftp file", async () => {
    const url =
      "ftp://ftp.ensembl.org/pub/release-100/tsv/homo_sapiens/Homo_sapiens.GRCh38.100.entrez.tsv.gz";
    await setupTest(url, true);
  });
  it("verifies unsuccessful response from ftp file", async () => {
    const url =
      "ftp://ftp.this.is.fake.or.private.1000genomes.ebi.ac.uk/vol1/ftp/CHANGELOG";
    await setupTest(url, false);
  });
  it("handles an unknown protocol", async () => {
    const url = "s3://bucket/objectkey"; // We don't natively support s3 URIs
    await setupTest(url, false);
  });
  it("handles a string that is not a URL", async () => {
    await setupTest("not a url", false);
  });
  it("handles a request without any query string", async () => {
    // API Gateway sends null when there is no query string
    const result = await app.lambdaHandler({ queryStringParameters: null });
    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body).message).toBe(false);
  });

  describe("ftp options", function () {
    let access, size;
    beforeEach(function () {
      access = spyOn(ftp.Client.prototype, "access").and.resolveTo({});
      size = spyOn(ftp.Client.prototype, "size").and.resolveTo(10);
      spyOn(ftp.Client.prototype, "close");
    });
    it("passes the host without the port, and the port separately", async () => {
      await setupTest("ftp://example.org:2121/dir/file.txt?x=1", true);
      expect(access).toHaveBeenCalledOnceWith({
        host: "example.org",
        secure: false,
        port: "2121",
      });
      expect(size).toHaveBeenCalledOnceWith("/dir/file.txt?x=1");
    });
    it("uses a secure connection for sftp and no port when there is none", async () => {
      await setupTest("sftp://example.org/file.txt", true);
      expect(access).toHaveBeenCalledOnceWith({
        host: "example.org",
        secure: true,
      });
      expect(size).toHaveBeenCalledOnceWith("/file.txt");
    });
    it("reports a file of size 0 as not found", async () => {
      size.and.resolveTo(0);
      await setupTest("ftp://example.org/empty.txt", false);
    });
  });
});

async function setupTest(url, expectedMessage) {
  event = {
    queryStringParameters: {
      url: url,
    },
  };
  const result = await app.lambdaHandler(event, context);
  expect(result).toBeDefined();
  expect(result.statusCode).toBe(200);
  let response = JSON.parse(result.body);
  expect(response).toBeDefined();
  expect(response.message).toBe(expectedMessage);
}

"use strict";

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

import { describe, test, before, after } from "node:test";
import assert from "node:assert";
import http from "node:http";
import { AddressInfo } from "node:net";
import zlib from "node:zlib";
import fetch from "node-fetch";

import processor from "../src/processor.js";
import { handleDisconnect } from "../src/disconnect.js";
import Pipeline from "../src/pipeline.js";
import Platform from "../src/platform.js";

interface Received {
  headers: http.IncomingHttpHeaders;
  body: string;
}

const payload = JSON.stringify({ document: "x".repeat(4096) });

describe("processor with real HTTP responses", () => {
  let server: http.Server;
  let base: string;
  const received: Received[] = [];
  const calls: string[] = [];
  const platform: Platform = {
    fetch,
    log: () => {},
    logs: () => {},
    trace: () => {},
    warn: () => {},
    error: () => {},
  };

  before(async () => {
    server = http.createServer((req, res) => {
      calls.push(req.url ?? "");
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        if (req.url === "/slow") {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.write("partial");
          const delayedEnd = setTimeout(() => res.end("complete"), 1000);
          res.on("close", () => clearTimeout(delayedEnd));
        } else if (req.url === "/blob" || req.url === "/large") {
          const gzipped = zlib.gzipSync(payload);
          res.writeHead(200, {
            "Content-Type": "application/json",
            "Content-Encoding": "gzip",
            "Content-Length": gzipped.length,
          });
          res.end(gzipped);
        } else {
          received.push({ headers: req.headers, body: Buffer.concat(chunks).toString() });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end("{}");
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(() => {
    server.close();
  });

  for (const version of [undefined, "v3"]) {
    test(`${version} forwards the decompressed body with its actual length`, async () => {
      received.length = 0;
      const request = {
        id: `gzip-${version}`,
        version,
        name: "gzip",
        steps: [
          { method: "GET", endpoint: `${base}/blob` },
          { method: "POST", endpoint: `${base}/sink` },
        ],
      } as unknown as Pipeline;

      const result = await processor(request, platform);

      assert.strictEqual(result.status, 200, JSON.stringify(result.error));
      assert.strictEqual(received.length, 1);
      assert.strictEqual(received[0].body, payload);
      assert.strictEqual(received[0].headers["content-length"], String(Buffer.byteLength(payload)));
      assert.strictEqual(received[0].headers["content-type"], "application/json");
    });
  }

  test("enforces the endpoint deadline while reading the response body", async () => {
    calls.length = 0;
    const previous = process.env.SWAYER_ENDPOINT_TIMEOUT_MS;
    process.env.SWAYER_ENDPOINT_TIMEOUT_MS = "50";
    try {
      const request = {
        id: "slow-body-timeout",
        name: "slow-body-timeout",
        steps: [
          { method: "POST", endpoint: `${base}/slow` },
          { method: "POST", endpoint: `${base}/should-not-run` },
        ],
        events: { retry: { method: "POST", endpoint: `${base}/retry` } },
      } as Pipeline;

      const result = await processor(request, platform);

      assert.strictEqual(result.status, 503);
      assert.strictEqual((result.error as { message: string }).message, `POST endpoint ${base}/slow timed out after 50 ms`);
      assert.deepStrictEqual(calls, ["/slow", "/retry"]);
    } finally {
      if (previous === undefined) delete process.env.SWAYER_ENDPOINT_TIMEOUT_MS;
      else process.env.SWAYER_ENDPOINT_TIMEOUT_MS = previous;
    }
  });

  test("rejects a decoded response body that exceeds the configured limit", async () => {
    assert.ok(zlib.gzipSync(payload).length < 1024);
    assert.ok(Buffer.byteLength(payload) > 1024);
    calls.length = 0;
    const previous = process.env.SWAYER_ENDPOINT_MAX_RESPONSE_BYTES;
    process.env.SWAYER_ENDPOINT_MAX_RESPONSE_BYTES = "1024";
    try {
      const request = {
        id: "oversized-body",
        name: "oversized-body",
        steps: [
          { method: "GET", endpoint: `${base}/large` },
          { method: "POST", endpoint: `${base}/should-not-run` },
        ],
        events: { failure: { method: "POST", endpoint: `${base}/failure` } },
      } as Pipeline;

      const result = await processor(request, platform);

      assert.strictEqual(result.status, 400);
      assert.strictEqual(
        (result.error as { message: string }).message,
        `GET endpoint ${base}/large exceeded the response limit of 1024 bytes`,
      );
      assert.deepStrictEqual(calls, ["/large", "/failure"]);
    } finally {
      if (previous === undefined) delete process.env.SWAYER_ENDPOINT_MAX_RESPONSE_BYTES;
      else process.env.SWAYER_ENDPOINT_MAX_RESPONSE_BYTES = previous;
    }
  });

  test("aborts response body consumption when the pipeline is disconnected", async () => {
    calls.length = 0;
    let markBodyStarted!: () => void;
    const bodyStarted = new Promise<void>((resolve) => {
      markBodyStarted = resolve;
    });
    const previous = process.env.SWAYER_ENDPOINT_TIMEOUT_MS;
    process.env.SWAYER_ENDPOINT_TIMEOUT_MS = "5000";
    try {
      const request = {
        id: "slow-body-disconnect",
        name: "slow-body-disconnect",
        steps: [{ method: "POST", endpoint: `${base}/slow` }],
        events: { retry: { method: "POST", endpoint: `${base}/retry` } },
      } as Pipeline;
      const observedPlatform: Platform = {
        ...platform,
        fetch: async (url, init) => {
          const response = await fetch(url, init);
          if (String(url).endsWith("/slow")) response.body?.once("data", markBodyStarted);
          return response;
        },
      };

      const processing = processor(request, observedPlatform);
      await bodyStarted;
      const startedAt = performance.now();
      await handleDisconnect(request.id as string);
      const result = await processing;

      assert.strictEqual(result.status, 503);
      assert.strictEqual(result.message, "Pipeline interrupted before completion");
      assert.ok(performance.now() - startedAt < 500, "disconnect did not promptly stop body consumption");
      assert.deepStrictEqual(calls, ["/slow", "/retry"]);
    } finally {
      if (previous === undefined) delete process.env.SWAYER_ENDPOINT_TIMEOUT_MS;
      else process.env.SWAYER_ENDPOINT_TIMEOUT_MS = previous;
    }
  });
});

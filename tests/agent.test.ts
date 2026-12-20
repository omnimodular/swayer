import { describe, test } from "node:test";
import assert from "node:assert";
import { once } from "node:events";
import http from "node:http";
import { Socket } from "node:net";

import { createAgents, getAgent, httpAgent, httpsAgent } from "../src/agent.js";

describe("agent", () => {
  test("reuses a connection until the idle timeout expires", async (t) => {
    const agents = createAgents(100);
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Keep-Alive": "timeout=60", "Content-Length": "0" });
      res.end();
    });
    server.keepAliveTimeout = 60_000;
    let connections = 0;
    server.on("connection", () => connections++);
    t.after(() => {
      agents.httpAgent.destroy();
      agents.httpsAgent.destroy();
      server.close();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}`;

    async function request(expectReuse: boolean) {
      const req = http.get(url, { agent: agents.httpAgent });
      const [res] = await once(req, "response");
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(req.reusedSocket, expectReuse);
      const socket = req.socket;
      assert.ok(socket);
      assert.strictEqual(socket.timeout, 30_000);
      res.resume();
      await once(res, "end");
      return socket;
    }

    await request(false);
    const socket = await request(true);
    assert.strictEqual(connections, 1);
    await once(socket, "close", { signal: AbortSignal.timeout(500) });
    await request(false);
    assert.strictEqual(connections, 2);
  });

  test("both agents limit idle sockets to four seconds by default", () => {
    for (const agent of [httpAgent, httpsAgent]) {
      const socket = new Socket();
      try {
        agent.keepSocketAlive(socket);
        assert.strictEqual(socket.timeout, 4000);
      } finally {
        socket.destroy();
      }
    }
  });

  test("returns http agent for http URLs", () => {
    assert.strictEqual(getAgent("http://api/test"), httpAgent);
  });

  test("returns https agent for https URLs", () => {
    assert.strictEqual(getAgent("https://api/test"), httpsAgent);
  });

  test("httpAgent has keepAlive enabled", () => {
    assert.strictEqual((httpAgent as any).keepAlive, true);
  });

  test("httpsAgent has keepAlive enabled", () => {
    assert.strictEqual((httpsAgent as any).keepAlive, true);
  });
});

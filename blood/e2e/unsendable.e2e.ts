import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { judgesBunServer, spawnServer, TEST_TIMEOUT_MS, type ServerUnderTest } from "./harness.ts";
import { exchange, RawConnection, requestText } from "./raw-http.ts";
import { FakeTunnel } from "./tunnel.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

let server: ServerUnderTest;

beforeEach(async () => {
  server = await spawnServer();
});

afterEach(async () => {
  await server?.stop();
});

test.skipIf(judgesBunServer).each([
  ["a header value outside Latin-1", { headers: { "x-wide": "\u4e2d" } }],
  ["a header name with a space", { headers: { "bad name": "1" } }],
  ["a header value with a line break", { headers: { "x-split": "1\r\nx-injected: 1" } }],
  ["an informational status", { status: 100 }],
])("a tunnel response with %s does not stop the server", async (_, reply) => {
  const { tunnel, host } = await FakeTunnel.register(server);
  const connection = await RawConnection.open(server.port);
  connection.write(requestText({ host, path: "/unsendable" }));
  const request = await tunnel.nextRequest("/unsendable");

  tunnel.send({ type: "response", id: request.id, status: 200, headers: {}, ...reply });
  await tunnel.settle();
  const health = await exchange(server.port, requestText({ host: server.domain, path: "/health" }));
  connection.destroy();

  expect(health.status).toBe(200);
});

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnServer, type ServerUnderTest } from "./harness.ts";
import { RawConnection, requestText } from "./raw-http.ts";
import { FakeTunnel } from "./tunnel.ts";

const REQUEST_TIMEOUT_MS = 30_000;
const LOAD_MARGIN_MS = 45_000;

setDefaultTimeout(REQUEST_TIMEOUT_MS + 2 * LOAD_MARGIN_MS);

let server: ServerUnderTest;

beforeAll(async () => {
  server = await spawnServer();
});

afterAll(async () => {
  await server?.stop();
});

test("a request the tunnel never answers gets 504 after 30 seconds", async () => {
  const { tunnel, host } = await FakeTunnel.register(server);
  const connection = await RawConnection.open(server.port);
  const started = performance.now();
  connection.write(requestText({ host }));
  await tunnel.nextRequest();

  const response = await connection.readResponse({ ms: REQUEST_TIMEOUT_MS + LOAD_MARGIN_MS });
  connection.destroy();

  expect(response.status).toBe(504);
  expect(performance.now() - started).toBeGreaterThanOrEqual(REQUEST_TIMEOUT_MS - 1_000);
});

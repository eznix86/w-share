import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnClient, type RunningClient } from "./client.ts";
import { freePort, spawnServer, TEST_TIMEOUT_MS, type ServerUnderTest } from "./harness.ts";
import { exchange, RawConnection, requestText } from "./raw-http.ts";
import { FakeTunnel } from "./tunnel.ts";
import { startHttpUpstream, type Upstream } from "./upstream.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

const PARALLEL_REQUESTS = 50;
const WELL_BEFORE_THE_REQUEST_TIMEOUT_MS = 15_000;

let server: ServerUnderTest;
let upstream: Upstream;
let client: RunningClient;
let orphanClient: RunningClient;

beforeAll(async () => {
  upstream = startHttpUpstream((request) => new Response(new URL(request.url).search));
  server = await spawnServer();
  client = await spawnClient(server, { target: `127.0.0.1:${upstream.port}` });
  orphanClient = await spawnClient(server, { target: `127.0.0.1:${await freePort()}` });
});

afterAll(async () => {
  await orphanClient?.stop();
  await client?.stop();
  await server?.stop();
  upstream?.stop();
});

test("a tunnel that drops with a request pending gives 502 long before the timeout", async () => {
  const { tunnel, host } = await FakeTunnel.register(server);
  const connection = await RawConnection.open(server.port);
  connection.write(requestText({ host }));
  await tunnel.nextRequest();

  await tunnel.close();
  const response = await connection.readResponse({ ms: WELL_BEFORE_THE_REQUEST_TIMEOUT_MS });
  connection.destroy();

  expect(response.status).toBe(502);
});

test("an upstream that is down gives 502", async () => {
  const response = await exchange(server.port, requestText({ host: orphanClient.host }));

  expect(response.status).toBe(502);
});

describe("many requests at once", () => {
  const numbers = Array.from({ length: PARALLEL_REQUESTS }, (_, index) => index);

  test("each gets its own answer through the real client", async () => {
    const answers = await Promise.all(
      numbers.map(async (number) => {
        const response = await exchange(server.port, requestText({ host: client.host, path: `/?n=${number}` }));

        return response.body.toString();
      }),
    );

    expect(answers).toEqual(numbers.map((number) => `?n=${number}`));
  });

  test("each gets its own answer when the tunnel replies in reverse order", async () => {
    const { tunnel, host } = await FakeTunnel.register(server);
    const answers = numbers.map(async (number) => {
      const response = await exchange(server.port, requestText({ host, path: `/${number}` }));

      return response.body.toString();
    });
    const requests = await Promise.all(numbers.map(() => tunnel.nextRequest()));

    for (const request of requests.reverse()) {
      tunnel.respond(request, { body: request.path });
    }

    expect(await Promise.all(answers)).toEqual(numbers.map((number) => `/${number}`));
    await tunnel.close();
  });
});

test("a visitor that leaves early does not disturb the next one", async () => {
  const { tunnel, host } = await FakeTunnel.register(server);
  const impatient = await RawConnection.open(server.port);
  impatient.write(requestText({ host, path: "/abandoned" }));
  const abandoned = await tunnel.nextRequest("/abandoned");
  impatient.destroy();
  await impatient.closed;

  tunnel.respond(abandoned, { body: "too late" });
  const patient = await RawConnection.open(server.port);
  patient.write(requestText({ host, path: "/next" }));
  tunnel.respond(await tunnel.nextRequest("/next"), { body: "on time" });
  const response = await patient.readResponse();
  patient.destroy();

  expect(response.body.toString()).toBe("on time");
  await tunnel.close();
});

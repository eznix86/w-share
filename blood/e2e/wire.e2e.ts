import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnServer, TEST_TIMEOUT_MS, type ServerUnderTest } from "./harness.ts";
import { exchange, headerValues, RawConnection, requestText } from "./raw-http.ts";
import { FakeTunnel } from "./tunnel.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

const credentials = { username: "ada", password: "s3cret:with-colon" };

let server: ServerUnderTest;
let tunnel: FakeTunnel;
let host: string;

beforeAll(async () => {
  server = await spawnServer();
  ({ tunnel, host } = await FakeTunnel.register(server));
});

afterAll(async () => {
  await server?.stop();
});

describe("header bytes above 0x7F", () => {
  test("a request header byte reaches the tunnel as the Latin-1 character", async () => {
    const connection = await RawConnection.open(server.port);

    connection.write(requestText({ host, path: "/latin1-in", headers: ["x-city: Caf\u00e9"] }));
    const request = await tunnel.nextRequest("/latin1-in");
    tunnel.respond(request);
    await connection.readResponse();
    connection.destroy();

    expect(request.headers["x-city"]).toBe("Caf\u00e9");
  });

  test("a Latin-1 character in a response header leaves the server as one byte", async () => {
    const connection = await RawConnection.open(server.port);
    connection.write(requestText({ host, path: "/latin1-out" }));
    const request = await tunnel.nextRequest("/latin1-out");

    tunnel.respond(request, { headers: { "x-city": "Caf\u00e9" } });
    const response = await connection.readResponse();
    connection.destroy();

    expect(Buffer.from(headerValues(response, "x-city")[0] ?? "", "latin1")).toEqual(Buffer.from([0x43, 0x61, 0x66, 0xe9]));
  });
});

test("the response to a HEAD carries the contentLength the tunnel reports", async () => {
  const connection = await RawConnection.open(server.port);
  connection.write(requestText({ method: "HEAD", host, path: "/sized" }));
  const request = await tunnel.nextRequest("/sized");

  tunnel.respond(request, { contentLength: 123_456 });
  const response = await connection.readResponse({ method: "HEAD" });
  connection.destroy();

  expect(headerValues(response, "content-length")).toEqual(["123456"]);
});

describe("a tunnel with a password", () => {
  let protectedTunnel: FakeTunnel;
  let protectedHost: string;

  beforeAll(async () => {
    ({ tunnel: protectedTunnel, host: protectedHost } = await FakeTunnel.register(server, { basicAuth: credentials }));
  });

  function basic(username: string, password: string): string {
    return `Authorization: Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
  }

  test.each([
    ["no credentials", []],
    ["a wrong password", [basic(credentials.username, "wrong")]],
    ["a wrong user", [basic("eve", credentials.password)]],
  ])("a visitor with %s gets a 401 challenge", async (_, headers) => {
    const response = await exchange(server.port, requestText({ host: protectedHost, headers }));

    expect(response.status).toBe(401);
    expect(headerValues(response, "www-authenticate")).toEqual(['Basic realm="w-share"']);
  });

  test("a visitor with the right credentials is forwarded", async () => {
    const connection = await RawConnection.open(server.port);
    connection.write(requestText({ host: protectedHost, headers: [basic(credentials.username, credentials.password)] }));

    const request = await protectedTunnel.nextRequest();
    protectedTunnel.respond(request, { body: "in" });
    const response = await connection.readResponse();
    connection.destroy();

    expect(response.body.toString()).toBe("in");
  });
});

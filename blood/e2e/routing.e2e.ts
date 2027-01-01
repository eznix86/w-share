import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { z } from "zod";
import { spawnServer, TEST_TIMEOUT_MS, uniqueName, type ServerUnderTest } from "./harness.ts";
import { exchange, headerValues, RawConnection, requestText, type RawResponse } from "./raw-http.ts";
import { FakeTunnel, type TunnelRequest } from "./tunnel.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

const rootStatusSchema = z.object({ ok: z.literal(true), message: z.string(), websocket: z.literal("/ws"), domain: z.string() });

let server: ServerUnderTest;
let tunnel: FakeTunnel;
let tunnelName: string;
let tunnelHost: string;

beforeAll(async () => {
  server = await spawnServer();
  ({ tunnel, name: tunnelName, host: tunnelHost } = await FakeTunnel.register(server));
});

afterAll(async () => {
  await server?.stop();
});

async function forwarded(options: {
  host?: string;
  path: string;
  headers?: string[];
}): Promise<{ request: TunnelRequest; response: RawResponse }> {
  const connection = await RawConnection.open(server.port);

  connection.write(requestText({ host: options.host ?? tunnelHost, path: options.path, headers: options.headers }));
  const request = await tunnel.nextRequest(options.path);
  tunnel.respond(request, { body: "answered" });
  const response = await connection.readResponse();
  connection.destroy();

  return { request, response };
}

describe("the root domain", () => {
  test.each(["/", "/health"])("%s reports that the server is running", async (path) => {
    const response = await exchange(server.port, requestText({ host: server.domain, path }));

    expect(response.status).toBe(200);
    expect(headerValues(response, "content-type")[0]).toStartWith("application/json");
    expect(rootStatusSchema.parse(JSON.parse(response.body.toString())).domain).toBe(server.domain);
  });

  test("an unknown path is a 404 HTML page", async () => {
    const response = await exchange(server.port, requestText({ host: server.domain, path: "/nothing-here" }));

    expect(response.status).toBe(404);
    expect(headerValues(response, "content-type")[0]).toStartWith("text/html");
    expect(headerValues(response, "cache-control")).toEqual(["no-store"]);
  });

  test("an unknown subdomain is a 404", async () => {
    const response = await exchange(server.port, requestText({ host: server.hostOf(uniqueName("nobody")) }));

    expect(response.status).toBe(404);
  });
});

describe("the Host header", () => {
  test("case and port are ignored when the tunnel is picked", async () => {
    const host = `${tunnelName.toUpperCase()}.${server.domain.toUpperCase()}:4443`;

    const { response } = await forwarded({ host, path: "/cased" });

    expect(response.body.toString()).toBe("answered");
  });

  test("the upstream sees the public host in x-forwarded-host", async () => {
    const host = `${tunnelHost}:4443`;

    const { request } = await forwarded({ host, path: "/forwarded-host" });

    expect(request.headers["x-forwarded-host"]).toBe(host);
  });

  test("the upstream sees the scheme and port in x-forwarded headers", async () => {
    const { request } = await forwarded({ path: "/forwarded-scheme" });

    expect(request.headers["x-forwarded-proto"]).toBe("http");
    expect(request.headers["x-forwarded-port"]).toBe("80");
  });
});

test("forwarding headers sent by the visitor are replaced or dropped", async () => {
  const spoofed = [
    "x-forwarded-host: spoofed.example",
    "x-forwarded-proto: gopher",
    "x-forwarded-port: 1",
    "x-forwarded-for: 203.0.113.9",
    "x-real-ip: 203.0.113.9",
    "cf-connecting-ip: 203.0.113.9",
    "true-client-ip: 203.0.113.9",
    "forwarded: for=203.0.113.9",
  ];

  const { request } = await forwarded({ path: "/spoofed", headers: spoofed });

  expect(request.headers).toEqual({
    "x-forwarded-host": tunnelHost,
    "x-forwarded-proto": "http",
    "x-forwarded-port": "80",
  });
});

test("hop-by-hop headers do not reach the upstream and end-to-end ones do", async () => {
  const headers = [
    "keep-alive: timeout=5",
    "proxy-authorization: Basic c2VjcmV0",
    "proxy-authenticate: Basic",
    "te: trailers",
    "trailer: x-checksum",
    "cookie: session=abc",
    "x-custom: kept",
  ];

  const { request } = await forwarded({ path: "/hop", headers });

  expect(Object.keys(request.headers).sort()).toEqual(
    ["cookie", "x-custom", "x-forwarded-host", "x-forwarded-port", "x-forwarded-proto"],
  );
});

test("framing headers sent by the tunnel do not corrupt the response", async () => {
  const connection = await RawConnection.open(server.port);
  connection.write(requestText({ host: tunnelHost, path: "/framing" }));
  const request = await tunnel.nextRequest("/framing");

  tunnel.respond(request, { headers: { "content-length": "999" }, body: "abc" });
  const response = await connection.readResponse();
  connection.destroy();

  expect(headerValues(response, "content-length")).toEqual(["3"]);
  expect(response.body.toString()).toBe("abc");
});

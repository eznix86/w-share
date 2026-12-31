import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { z } from "zod";
import { spawnClient, type RunningClient } from "./client.ts";
import { spawnServer, TEST_TIMEOUT_MS, type ServerUnderTest } from "./harness.ts";
import { exchange, headerValues, RawConnection, requestText } from "./raw-http.ts";
import { digest, patternedBytes, startHttpUpstream, type Upstream } from "./upstream.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

const MAX_BODY_BYTES = 10_485_760;
const LARGE_BODY_BYTES = 9 * 1024 * 1024;
const LARGE_BODY = patternedBytes(LARGE_BODY_BYTES);

const echoSchema = z.object({
  method: z.string(),
  path: z.string(),
  headers: z.record(z.string(), z.string()),
  bodyLength: z.number(),
  bodyDigest: z.string(),
});

let server: ServerUnderTest;
let upstream: Upstream;
let client: RunningClient;

async function serve(request: Request): Promise<Response> {
  const url = new URL(request.url);

  switch (url.pathname) {
    case "/created":
      return new Response("made", { status: 201, headers: { "x-upstream": "yes", "content-type": "text/plain" } });
    case "/no-content":
      return new Response(null, { status: 204, headers: { "x-upstream": "yes" } });
    case "/not-modified":
      return new Response(null, { status: 304, headers: { etag: '"v1"' } });
    case "/redirect":
      return new Response(null, { status: 302, headers: { location: "/redirect-target" } });
    case "/cookies":
      return new Response("ok", {
        headers: [
          ["set-cookie", "first=1"],
          ["set-cookie", "second=2; Expires=Wed, 21 Oct 2037 07:28:00 GMT"],
          ["set-cookie", "third=3"],
        ],
      });
    case "/object":
      return new Response(request.method === "HEAD" ? null : "x".repeat(300_000), {
        headers: { "content-length": "300000" },
      });
    case "/large":
      return new Response(LARGE_BODY);
    default: {
      const body = await request.arrayBuffer();

      return Response.json({
        method: request.method,
        path: `${url.pathname}${url.search}`,
        headers: Object.fromEntries(request.headers),
        bodyLength: body.byteLength,
        bodyDigest: digest(body),
      });
    }
  }
}

beforeAll(async () => {
  upstream = startHttpUpstream(serve);
  server = await spawnServer();
  client = await spawnClient(server, { target: `127.0.0.1:${upstream.port}` });
});

afterAll(async () => {
  await client?.stop();
  await server?.stop();
  upstream?.stop();
});

function visit(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${server.httpUrl}${path}`, {
    ...init,
    redirect: "manual",
    headers: { host: client.host, ...init.headers },
  });
}

async function echo(response: Response): Promise<z.infer<typeof echoSchema>> {
  return echoSchema.parse(await response.json());
}

describe("plain requests", () => {
  test("a GET passes the status, headers and body of the upstream through", async () => {
    const response = await visit("/created");

    expect(response.status).toBe(201);
    expect(response.headers.get("x-upstream")).toBe("yes");
    expect(response.headers.get("content-type")).toBe("text/plain");
    expect(await response.text()).toBe("made");
  });

  test("the path and query reach the upstream with their encoding unchanged", async () => {
    const path = "/a%20b/%2F/caf%C3%A9?x=1&x=2&empty=&q=%C3%A9+%26";

    const response = await exchange(server.port, requestText({ host: client.host, path }));

    expect(echoSchema.parse(JSON.parse(response.body.toString())).path).toBe(path);
  });

  test("a POST with Content-Length delivers the exact bytes", async () => {
    const body = patternedBytes(4_096);

    const received = await echo(await visit("/echo", { method: "POST", body }));

    expect(received.method).toBe("POST");
    expect(received.bodyDigest).toBe(digest(body));
  });

  test("a chunked POST reaches the upstream as one body", async () => {
    const request = requestText({
      method: "POST",
      path: "/echo",
      host: client.host,
      headers: ["Transfer-Encoding: chunked"],
      body: "6\r\nhello \r\n5\r\nworld\r\n0\r\n\r\n",
    });

    const response = await exchange(server.port, request);

    const received = echoSchema.parse(JSON.parse(response.body.toString()));
    expect(received.bodyDigest).toBe(digest(Buffer.from("hello world")));
    expect(received.headers["transfer-encoding"]).toBeUndefined();
  });

  test("an empty POST delivers an empty body", async () => {
    const received = await echo(await visit("/echo", { method: "POST", body: "" }));

    expect(received.bodyLength).toBe(0);
  });
});

describe("responses without a body", () => {
  test("a HEAD keeps the upstream content-length and sends no body", async () => {
    const connection = await RawConnection.open(server.port);

    connection.write(requestText({ method: "HEAD", path: "/object", host: client.host }));
    const head = await connection.readResponse({ method: "HEAD" });
    connection.write(requestText({ path: "/created", host: client.host }));
    const following = await connection.readResponse();
    connection.destroy();

    expect(head.status).toBe(200);
    expect(headerValues(head, "content-length")).toEqual(["300000"]);
    expect(following.statusLine.startsWith("HTTP/1.1 201")).toBe(true);
  });

  test("a 204 arrives with its headers and no body", async () => {
    const response = await exchange(server.port, requestText({ path: "/no-content", host: client.host }));

    expect(response.status).toBe(204);
    expect(headerValues(response, "x-upstream")).toEqual(["yes"]);
  });

  test("a 304 arrives with its etag", async () => {
    const response = await visit("/not-modified", { headers: { "if-none-match": '"v1"' } });

    expect(response.status).toBe(304);
    expect(response.headers.get("etag")).toBe('"v1"');
  });

  test("a redirect is passed to the browser and not followed", async () => {
    const response = await visit("/redirect");

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/redirect-target");
  });

  test("of several set-cookie headers only the last one reaches the browser", async () => {
    const response = await visit("/cookies");

    expect(response.headers.getSetCookie()).toEqual(["third=3"]);
  });
});

describe("large bodies", () => {
  test("a 9 MB request body arrives intact", async () => {
    const received = await echo(await visit("/echo", { method: "POST", body: LARGE_BODY }));

    expect(received.bodyLength).toBe(LARGE_BODY_BYTES);
    expect(received.bodyDigest).toBe(digest(LARGE_BODY));
  });

  test("a 9 MB response body arrives intact", async () => {
    const response = await visit("/large");

    expect(digest(await response.arrayBuffer())).toBe(digest(LARGE_BODY));
  });

  test("a declared body over 10 MB is refused with 413", async () => {
    const request = requestText({
      method: "POST",
      path: "/echo",
      host: client.host,
      headers: [`Content-Length: ${MAX_BODY_BYTES + 1}`],
    });

    const response = await exchange(server.port, request);

    expect(response.status).toBe(413);
  });

  test("a chunked body over 10 MB is refused with 413", async () => {
    const chunk = "a".repeat(MAX_BODY_BYTES + 1);
    const request = requestText({
      method: "POST",
      path: "/echo",
      host: client.host,
      headers: ["Transfer-Encoding: chunked"],
      body: `${chunk.length.toString(16)}\r\n${chunk}\r\n0\r\n\r\n`,
    });

    const response = await exchange(server.port, request);

    expect(response.status).toBe(413);
  });
});

test("one connection serves two requests in turn", async () => {
  const connection = await RawConnection.open(server.port);

  connection.write(requestText({ path: "/first", host: client.host }));
  const first = await connection.readResponse();
  connection.write(requestText({ path: "/second", host: client.host }));
  const second = await connection.readResponse();
  connection.destroy();

  expect(echoSchema.parse(JSON.parse(first.body.toString())).path).toBe("/first");
  expect(echoSchema.parse(JSON.parse(second.body.toString())).path).toBe("/second");
});

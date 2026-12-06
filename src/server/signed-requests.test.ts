import { afterAll, beforeAll, expect, test } from "bun:test";
import { startServer } from "./index.ts";
import { startClient } from "../client/index.ts";
import { parseHostHeaderOption } from "../shared/utils.ts";

const TOKEN = "test-token";
const DOMAIN = "test.local";
const SERVER_PORT = 18091;
const UPSTREAM_PORT = 18092;

type Seen = { host: string | null; contentEncoding: string | null; body: Uint8Array };

let server: ReturnType<typeof startServer>;
let upstream: ReturnType<typeof Bun.serve>;
let seen: Seen | undefined;

beforeAll(async () => {
  upstream = Bun.serve({
    port: UPSTREAM_PORT,
    async fetch(request) {
      seen = {
        host: request.headers.get("host"),
        contentEncoding: request.headers.get("content-encoding"),
        body: new Uint8Array(await request.arrayBuffer()),
      };

      return new Response("ok");
    },
  });

  server = startServer({ token: TOKEN, domain: DOMAIN, port: SERVER_PORT });

  const modes = {
    rewrite: "rewrite",
    preserve: "preserve",
    literal: "storage.internal:9000",
  } as const;

  for (const [subdomain, mode] of Object.entries(modes)) {
    void startClient({
      target: `:${UPSTREAM_PORT}`,
      server: `http://127.0.0.1:${SERVER_PORT}`,
      token: TOKEN,
      subdomain,
      hostHeader: parseHostHeaderOption(mode),
      qr: false,
    });
    await waitForTunnelRegistration(subdomain);
  }
});

afterAll(() => {
  server.server.stop(true);
  upstream.stop(true);
});

async function waitForTunnelRegistration(subdomain: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const response = await fetch(`http://127.0.0.1:${SERVER_PORT}/health`, {
      headers: { host: `${subdomain}.${DOMAIN}` },
    }).catch(() => null);

    if (response && response.status !== 404) {
      return;
    }

    await Bun.sleep(50);
  }

  throw new Error("Tunnel client did not register in time");
}

async function send(subdomain: string, init: { headers?: Record<string, string>; body?: Uint8Array } = {}): Promise<Seen> {
  seen = undefined;

  const response = await fetch(`http://127.0.0.1:${SERVER_PORT}/object`, {
    method: "PUT",
    headers: { host: `${subdomain}.${DOMAIN}`, ...init.headers },
    body: init.body,
  });

  expect(response.status).toBe(200);

  if (!seen) {
    throw new Error("Target received no request");
  }

  return seen;
}

test("a request keeps its Content-Encoding header and raw body bytes through the tunnel", async () => {
  const body = Uint8Array.from([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef, 0x00, 0xff]);

  const received = await send("rewrite", { headers: { "content-encoding": "gzip" }, body });

  expect(received.contentEncoding).toBe("gzip");
  expect(Array.from(received.body)).toEqual(Array.from(body));
});

test("the default host header mode rewrites Host to the local target", async () => {
  const received = await send("rewrite");

  expect(received.host).toBe(`127.0.0.1:${UPSTREAM_PORT}`);
});

test("--host-header preserve delivers the public host to the target", async () => {
  const received = await send("preserve");

  expect(received.host).toBe(`preserve.${DOMAIN}`);
});

test("--host-header with a literal value delivers that Host to the target", async () => {
  const received = await send("literal");

  expect(received.host).toBe("storage.internal:9000");
});

test("--host-header rejects a value that is not a host", () => {
  expect(() => parseHostHeaderOption("bad value/with spaces")).toThrow("--host-header");
});

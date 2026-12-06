import { afterAll, beforeAll, expect, test } from "bun:test";
import { startServer } from "./index.ts";
import { startClient } from "../client/index.ts";
import { parseHostHeaderOption } from "../shared/utils.ts";

const TOKEN = "test-token";
const DOMAIN = "test.local";
const SERVER_PORT = 18093;
const UPSTREAM_PORT = 18094;
const SUBDOMAIN = "lengths";
const BODY = new Uint8Array(300000).fill(0x61);

let server: ReturnType<typeof startServer>;
let upstream: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
  upstream = Bun.serve({
    port: UPSTREAM_PORT,
    fetch(request) {
      return new Response(request.method === "HEAD" ? null : BODY, {
        headers: { "content-length": String(BODY.byteLength), "content-type": "application/octet-stream" },
      });
    },
  });

  server = startServer({ token: TOKEN, domain: DOMAIN, port: SERVER_PORT });

  void startClient({
    target: `:${UPSTREAM_PORT}`,
    server: `http://127.0.0.1:${SERVER_PORT}`,
    token: TOKEN,
    subdomain: SUBDOMAIN,
    hostHeader: parseHostHeaderOption("rewrite"),
    qr: false,
  });

  for (let attempt = 0; attempt < 100; attempt += 1) {
    const response = await fetch(`http://127.0.0.1:${SERVER_PORT}/health`, {
      headers: { host: `${SUBDOMAIN}.${DOMAIN}` },
    }).catch(() => null);

    if (response && response.status !== 404) {
      return;
    }

    await Bun.sleep(50);
  }

  throw new Error("Tunnel client did not register in time");
});

afterAll(() => {
  server.server.stop(true);
  upstream.stop(true);
});

async function rawResponse(method: string, path: string): Promise<{ head: string; body: Buffer }> {
  const chunks: Buffer[] = [];
  const done = Promise.withResolvers<void>();

  const socket = await Bun.connect({
    hostname: "127.0.0.1",
    port: SERVER_PORT,
    socket: {
      data(socket, data) {
        chunks.push(Buffer.from(data));

        if (method === "HEAD") {
          setTimeout(() => socket.end(), 100);
        }
      },
      close() {
        done.resolve();
      },
      error() {
        done.resolve();
      },
    },
  });

  socket.write(`${method} ${path} HTTP/1.1\r\nhost: ${SUBDOMAIN}.${DOMAIN}\r\nconnection: close\r\n\r\n`);
  await done.promise;

  const raw = Buffer.concat(chunks);
  const split = raw.indexOf("\r\n\r\n");

  return { head: raw.subarray(0, split).toString("latin1"), body: raw.subarray(split + 4) };
}

function headerValue(head: string, name: string): string | undefined {
  const line = head.split("\r\n").find((entry) => entry.toLowerCase().startsWith(`${name}:`));

  return line?.slice(name.length + 1).trim();
}

test("a HEAD request returns the upstream content-length on the wire with no body", async () => {
  const { head, body } = await rawResponse("HEAD", "/object");

  expect(head.startsWith("HTTP/1.1 200")).toBe(true);
  expect(headerValue(head, "content-length")).toBe("300000");
  expect(body.byteLength).toBe(0);
});

test("a GET request returns the length and the bytes of the real body", async () => {
  const { head, body } = await rawResponse("GET", "/object");

  expect(headerValue(head, "content-length")).toBe("300000");
  expect(body.byteLength).toBe(300000);
  expect(body.equals(Buffer.from(BODY))).toBe(true);
});

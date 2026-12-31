import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { startServer } from "../server/index.ts";
import { startClient } from "./index.ts";

const TOKEN = "test-token";
const DOMAIN = "test.local";
const SUBDOMAIN = "forward-host";

const reachedOtherHost: string[] = [];

let server: ReturnType<typeof startServer>;
let target: ReturnType<typeof startUpstream>;
let otherHost: ReturnType<typeof startUpstream>;

function startUpstream(name: string, onRequest: (path: string) => void) {
  return Bun.serve<{ path: string }, never>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, bunServer): Response | undefined {
      const path = new URL(request.url).pathname;
      onRequest(path);

      if (bunServer.upgrade(request, { data: { path } })) {
        return undefined;
      }

      return new Response(`${name} ${path}`);
    },
    websocket: {
      open(socket) {
        socket.send(`${name} ${socket.data.path}`);
      },
      message() {},
    },
  });
}

beforeAll(async () => {
  target = startUpstream("target", () => {});
  otherHost = startUpstream("other", (path) => reachedOtherHost.push(path));
  server = startServer({ token: TOKEN, domain: DOMAIN, port: 0 });

  void startClient({
    target: `127.0.0.1:${target.port}`,
    server: `http://127.0.0.1:${server.server.port}`,
    token: TOKEN,
    subdomain: SUBDOMAIN,
    qr: false,
  });

  await waitForTunnelRegistration();
});

beforeEach(() => {
  reachedOtherHost.length = 0;
});

afterAll(() => {
  server.server.stop(true);
  target.stop(true);
  otherHost.stop(true);
});

async function waitForTunnelRegistration(): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const response = await fetch(`http://127.0.0.1:${server.server.port}/health`, {
      headers: { host: `${SUBDOMAIN}.${DOMAIN}` },
    }).catch(() => null);

    if (response && response.status !== 404) {
      return;
    }

    await Bun.sleep(50);
  }

  throw new Error("Tunnel client did not register in time");
}

function firstFrame(path: string, timeoutMs = 5_000): Promise<string> {
  const socket = new WebSocket(`ws://127.0.0.1:${server.server.port}${path}`, {
    headers: { host: `${SUBDOMAIN}.${DOMAIN}` },
  } as unknown as string[]);

  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("No frame received before timeout")), timeoutMs);

    socket.addEventListener("message", (event) => {
      clearTimeout(timer);
      resolve(String(event.data));
    }, { once: true });

    socket.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("WebSocket error"));
    }, { once: true });
  }).finally(() => socket.close());
}

async function rawGet(path: string): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  let received = "";

  const connection = await Bun.connect({
    hostname: "127.0.0.1",
    port: server.server.port ?? 0,
    socket: {
      data(_socket, chunk) {
        received += chunk.toString();
      },
      close() {
        resolve(received.slice(received.indexOf("\r\n\r\n") + 4));
      },
      error(_socket, error) {
        reject(error);
      },
    },
  });
  connection.write(`GET ${path} HTTP/1.1\r\nHost: ${SUBDOMAIN}.${DOMAIN}\r\nConnection: close\r\n\r\n`);

  return promise;
}

test("a request with a double slash path stays on the target", async () => {
  const path = `//127.0.0.1:${otherHost.port}/secret`;

  const answer = await rawGet(path);

  expect({ answer, reachedOtherHost }).toEqual({
    answer: expect.stringMatching(/^target \/+127\.0\.0\.1:\d+\/secret$/),
    reachedOtherHost: [],
  });
});

test("a WebSocket with a double slash path stays on the target", async () => {
  const path = `//127.0.0.1:${otherHost.port}/secret`;

  const frame = await firstFrame(path);

  expect({ frame, reachedOtherHost }).toEqual({ frame: `target ${path}`, reachedOtherHost: [] });
});

import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { parsedIncomingMessageSchema } from "../../src/shared/types.ts";
import { Browser } from "./browser.ts";
import { spawnClient } from "./client.ts";
import { Inbox, spawnServer, TOKEN, uniqueName, waitFor, type ServerUnderTest } from "./harness.ts";
import { exchange, requestText } from "./raw-http.ts";
import { distinctClientAddress, FakeTunnel } from "./tunnel.ts";
import { boundPort } from "./upstream.ts";

type Sender = "client" | "server";
type Recorded = { sender: Sender; message: Record<string, unknown> };
type ProxiedSocket = { upstream?: WebSocket; queued: string[] };

const FIXTURES = path.join(import.meta.dir, "fixtures");
const FIXED_ID = "0123456789ab";
const FIXED_DATE = "Thu, 01 Jan 2026 00:00:00 GMT";
const FIXED_SOCKET_KEY = "dGhlIHNhbXBsZSBub25jZQ==";
const OPTIONAL_FIELDS = ["basicAuth", "subdomain", "bodyBase64", "contentLength", "code", "reason"];
const basicAuth = { username: "fixture-user", password: "fixture-password" };

const messageSchema = z.record(z.string(), z.unknown());
const recorded: Recorded[] = [];
const replacements = new Map<string, string>([[TOKEN, "fixture-token"]]);

function record(sender: Sender, text: string): void {
  try {
    recorded.push({ sender, message: messageSchema.parse(JSON.parse(text)) });
  } catch {
    console.log(`Not recorded: a ${sender} message that is not a JSON object`);
  }
}

function startRecordingProxy(server: ServerUnderTest) {
  return Bun.serve<ProxiedSocket, never>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, bunServer) {
      const upgraded = bunServer.upgrade(request, { data: { queued: [] } });

      return upgraded ? undefined : new Response("not a websocket", { status: 400 });
    },
    websocket: {
      open(socket) {
        const upstream = new WebSocket(`${server.wsUrl}/ws`, { headers: { "x-forwarded-for": distinctClientAddress() } });

        socket.data.upstream = upstream;
        upstream.addEventListener("open", () => socket.data.queued.splice(0).forEach((text) => upstream.send(text)));
        upstream.addEventListener("message", (event) => {
          record("server", String(event.data));
          socket.send(String(event.data));
        });
        upstream.addEventListener("close", () => socket.close());
      },
      message(socket, data) {
        const text = String(data);

        record("client", text);

        if (socket.data.upstream?.readyState === WebSocket.OPEN) {
          socket.data.upstream.send(text);
        } else {
          socket.data.queued.push(text);
        }
      },
      close(socket) {
        socket.data.upstream?.close();
      },
    },
  });
}

function startFixtureUpstream() {
  return Bun.serve<{ path: string }, never>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, bunServer) {
      const { pathname } = new URL(request.url);

      if (request.headers.get("upgrade") && pathname !== "/refused") {
        return bunServer.upgrade(request, { data: { path: pathname } }) ? undefined : new Response("no", { status: 400 });
      }

      return new Response(pathname === "/empty" ? null : "hello", {
        status: pathname === "/empty" ? 204 : 200,
        headers: { "content-type": "text/plain" },
      });
    },
    websocket: {
      message(socket, message) {
        if (message === "close me") {
          socket.close(4001, "upstream is done");
          return;
        }

        socket.send(message);
      },
    },
  });
}

function has(sender: Sender, matches: (message: Record<string, unknown>) => boolean): boolean {
  return recorded.some((entry) => entry.sender === sender && matches(entry.message));
}

async function recordRealClient(server: ServerUnderTest, proxied: ServerUnderTest, targetPort: number): Promise<void> {
  const client = await spawnClient(proxied, { target: `127.0.0.1:${targetPort}`, basicAuth });
  const authorization = `Authorization: Basic ${Buffer.from(`${basicAuth.username}:${basicAuth.password}`).toString("base64")}`;
  const visit = (method: string, requestPath: string, extra: string[] = [], body = "") =>
    exchange(
      server.port,
      requestText({ method, path: requestPath, host: client.host, headers: [authorization, ...extra], body }),
      { method },
    );

  replacements.set(client.name, "fixed-name");

  await visit("GET", "/hello?q=1");
  await visit("POST", "/hello", ["Content-Length: 4"], "ping");
  await visit("HEAD", "/hello", []);
  await visit("GET", "/empty");

  const open = (socketPath: string) =>
    Browser.open(
      { ...server, wsUrl: `ws://${basicAuth.username}:${basicAuth.password}@127.0.0.1:${server.port}` },
      { host: client.host, path: socketPath },
    );
  const echo = await open("/echo");

  echo.socket.send("hello");
  await echo.next();
  echo.socket.send(new Uint8Array([0, 1, 2, 255]));
  await echo.next();
  echo.socket.send("close me");
  await echo.next();

  const leaving = await open("/leaving");

  leaving.socket.send("here");
  await leaving.next();
  leaving.socket.close();

  const refused = await open("/refused");

  await refused.next();
  await waitFor(() => has("client", (message) => message.type === "ping"), "the client to ping", 30_000);
  await waitFor(() => has("server", (message) => message.type === "pong"), "the server to pong");
  await client.stop();
}

async function recordProtocolReplies(proxied: ServerUnderTest): Promise<void> {
  const owner = await FakeTunnel.open(proxied);
  const name = uniqueName("fixture");

  replacements.set(name, "fixed-name");
  owner.send({ type: "register", token: TOKEN, subdomain: name });
  await owner.expect("registered");
  owner.send({ type: "register", token: TOKEN });
  await owner.expect("error");
  owner.sendRaw("{not json");
  await owner.expect("error");

  const taken = await FakeTunnel.open(proxied);

  taken.send({ type: "register", token: TOKEN, subdomain: name });
  await taken.expect("error");
  await taken.close();
  await owner.close();

  const stranger = await FakeTunnel.open(proxied);

  stranger.send({ type: "response", id: FIXED_ID, status: 200, headers: {} });
  await stranger.expect("error");

  const checker = await FakeTunnel.open(proxied);

  checker.send({ type: "auth-check", token: TOKEN });
  await checker.expect("auth-ok");

  const intruder = await FakeTunnel.open(proxied);

  intruder.send({ type: "auth-check", token: "wrong-token" });
  await intruder.expect("error");
}

async function recordRateLimit(server: ServerUnderTest): Promise<void> {
  const replies = new Inbox<string>();

  for (let attempt = 0; attempt <= 10; attempt += 1) {
    const socket = new WebSocket(`${server.wsUrl}/ws`);

    socket.addEventListener("open", () => socket.send(JSON.stringify({ type: "auth-check", token: "wrong-token" })));
    socket.addEventListener("message", (event) => replies.push(String(event.data)));

    const reply = await replies.take("a login reply");

    if (reply.includes("RATE_LIMITED")) {
      record("server", reply);
    }
  }
}

function fixed(value: unknown, key = ""): unknown {
  if (key === "id") {
    return FIXED_ID;
  }

  if (key === "date") {
    return FIXED_DATE;
  }

  if (key === "sec-websocket-key") {
    return FIXED_SOCKET_KEY;
  }

  if (typeof value === "string") {
    return [...replacements].reduce((text, [from, to]) => text.replaceAll(from, to), value);
  }

  const object = messageSchema.safeParse(value);

  return object.success
    ? Object.fromEntries(Object.entries(object.data).map(([field, entry]) => [field, fixed(entry, field)]))
    : value;
}

function fixtureName(message: Record<string, unknown>): string {
  const type = String(message.type);

  if (type === "registered") {
    return type;
  }

  if (type === "error") {
    return `error-${String(message.code ?? "invalid-message").toLowerCase().replaceAll("_", "-")}`;
  }

  if (type === "ws-proxy-data") {
    return `${type}-${message.isBinary ? "binary" : "text"}`;
  }

  const present = OPTIONAL_FIELDS.filter((field) => message[field] !== undefined).map((field) => field.toLowerCase());

  return present.length === 0 ? type : `${type}-with-${present.join("-")}`;
}

async function writeFixtures(domain: string): Promise<string[]> {
  const fixtures = new Map<string, string>();

  replacements.set(domain, "share.example");

  for (const { sender, message } of recorded) {
    const file = path.join(sender, `${fixtureName(message)}.json`);
    const stable = fixed(message);

    parsedIncomingMessageSchema.parse(stable);

    if (!fixtures.has(file)) {
      fixtures.set(file, `${JSON.stringify(stable, null, 2)}\n`);
    }
  }

  await rm(FIXTURES, { recursive: true, force: true });
  await mkdir(path.join(FIXTURES, "client"), { recursive: true });
  await mkdir(path.join(FIXTURES, "server"), { recursive: true });
  await Promise.all([...fixtures].map(([file, content]) => Bun.write(path.join(FIXTURES, file), content)));

  return [...fixtures.keys()].sort();
}

const server = await spawnServer();
const upstream = startFixtureUpstream();
const proxy = startRecordingProxy(server);
const proxyPort = boundPort(proxy);
const proxied = { ...server, httpUrl: `http://127.0.0.1:${proxyPort}`, wsUrl: `ws://127.0.0.1:${proxyPort}` };

try {
  await recordRealClient(server, proxied, boundPort(upstream));
  await recordProtocolReplies(proxied);
  await recordRateLimit(server);
  console.log((await writeFixtures(server.domain)).join("\n"));
} finally {
  await server.stop();
  await upstream.stop(true);
  await proxy.stop(true);
}

process.exit(0);

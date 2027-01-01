import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { chmod, writeFile } from "node:fs/promises";
import { createServer as createHttpSite } from "node:http";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Writable } from "node:stream";
import { createServer as createTlsServer } from "node:tls";
import { certFiles, makeCertificates } from "../localtls/e2e/certificates.ts";
import { cleanUp, run } from "../localtls/e2e/sandbox.ts";
import { open as openTerminal, type Question } from "../prompts/e2e/session.ts";
import { assigned, clientCommand, clientEnvironment, startClient, stopPrograms, type Client } from "./client-under-test.ts";
import { startFakeServer, type FakeServer, type Message, type Tunnel } from "./fake-server.ts";
import { freePort, Inbox, REPO_ROOT, spawnServer, startProgram, TEST_TIMEOUT_MS, TOKEN, uniqueName, waitFor, type ChildProgram, type ServerUnderTest } from "./harness.ts";
import { digest, patternedBytes, startHttpUpstream, type Upstream } from "./upstream.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

const WORKSPACE = join(import.meta.dir, "..");
const MIB = 1024 * 1024;
const scratch = mkdtempSync(join(tmpdir(), "w-client-build-"));
const built = join(scratch, "w");
const slowLookup = join(scratch, "client-live-probe");
const bunServer = process.env.W_SHARE_BUN_SERVER ?? "bun run index.ts serve";

beforeAll(async () => {
  const workspace = await Bun.file(join(WORKSPACE, "workspace.blood")).text();
  const version = /toolchain: "([^"]+)"/.exec(workspace)![1];

  const blood = Bun.which("mise") ? [Bun.which("mise")!, "x", `github:anomalyco/blood@${version}`, "--", "blood"] : ["blood"];
  const build = (target: string, out: string) => run([...blood, "build", target, "--release", "-o", out], WORKSPACE);

  await build("w.main", built);
  await build("client_live/probe", slowLookup);
  await makeCertificates();
  process.env.HOME = join(scratch, "home");
  process.env.XDG_CONFIG_HOME = join(scratch, "home", ".config");
  delete process.env.W_SHARE_TOKEN;
}, 900_000);

afterAll(() => {
  cleanUp();
  rmSync(scratch, { recursive: true, force: true });
});

const closed: Array<() => unknown> = [];

afterEach(async () => {
  await stopPrograms();

  for (const close of closed.splice(0)) {
    await close();
  }
});

function site(handle: (request: Request) => Response | Promise<Response>): Upstream {
  const upstream = startHttpUpstream(handle);

  closed.push(upstream.stop);

  return upstream;
}

const echo = (request: Request) =>
  request.arrayBuffer().then((body) =>
    Response.json({
      method: request.method,
      path: new URL(request.url).pathname + new URL(request.url).search,
      host: request.headers.get("host"),
      length: body.byteLength,
      digest: digest(body),
    }),
  );

type Seen = { method: string; path: string; host: string; length: number; digest: string };

const textOf = async (response: Response) => ({ status: response.status, body: await response.text() });

async function serverOf(command: string): Promise<ServerUnderTest> {
  const before = process.env.W_SHARE_E2E_SERVER;

  process.env.W_SHARE_E2E_SERVER = command;

  try {
    return await spawnServer();
  } finally {
    if (before === undefined) {
      delete process.env.W_SHARE_E2E_SERVER;
    } else {
      process.env.W_SHARE_E2E_SERVER = before;
    }
  }
}

describe.each([
  ["Blood", () => `${built} serve`],
  ["Bun", () => bunServer],
])("the client against the %s server", (kind, command) => {
  let server: ServerUnderTest;

  beforeAll(async () => {
    server = await serverOf(command());
  });

  afterAll(() => server.stop());

  async function tunnel(port: number | string, ...options: string[]) {
    const client = startClient(built, server.httpUrl, [typeof port === "number" ? `:${port}` : port, ...options]);
    const name = await assigned(client);

    return { client, name };
  }

  const visit = (name: string, path = "/", init: RequestInit & { headers?: Record<string, string> } = {}) =>
    fetch(`${server.httpUrl}${path}`, {
      redirect: "manual",
      ...init,
      headers: { host: server.hostOf(name), ...init.headers },
    });

  test("GET reaches the local site and shows one line", async () => {
    const upstream = site(echo);
    const { client, name } = await tunnel(upstream.port);

    const seen = (await (await visit(name, "/page?q=1")).json()) as Seen;

    expect(seen).toMatchObject({ method: "GET", path: "/page?q=1", host: `127.0.0.1:${upstream.port}` });
    await waitFor(() => /GET\s+\/page\?q=1\s+200/.test(client.stdout()), "the request line");
  });

  test("POST carries its body", async () => {
    const upstream = site(echo);
    const { name } = await tunnel(upstream.port);

    const seen = (await (await visit(name, "/form", { method: "POST", body: "a=1&b=2" })).json()) as Seen;

    expect(seen).toMatchObject({ method: "POST", length: 7, digest: digest(new TextEncoder().encode("a=1&b=2")) });
  });

  test("HEAD keeps the length and has no body", async () => {
    const upstream = site(() => new Response("0123456789"));
    const { name } = await tunnel(upstream.port);

    const response = await visit(name, "/", { method: "HEAD" });

    expect(response.headers.get("content-length")).toBe("10");
    expect(await response.text()).toBe("");
  });

  test("a 404, a redirect and two cookies pass as they are", async () => {
    const upstream = site((request) => {
      const path = new URL(request.url).pathname;

      if (path === "/moved") {
        return new Response(null, { status: 302, headers: { location: "/there" } });
      }

      if (path === "/cookies") {
        const headers = new Headers();
        headers.append("set-cookie", "a=1; Path=/");
        headers.append("set-cookie", "b=2; Path=/");
        return new Response("ok", { headers });
      }

      return new Response("no such page", { status: 404 });
    });
    const { name } = await tunnel(upstream.port);

    const missing = await textOf(await visit(name, "/nothing"));
    const moved = await visit(name, "/moved");
    const cookies = await visit(name, "/cookies");

    expect(missing).toEqual({ status: 404, body: "no such page" });
    expect([moved.status, moved.headers.get("location")]).toEqual([302, "/there"]);
    expect(cookies.headers.getSetCookie().at(-1)).toBe("b=2; Path=/");
  });

  test("10 MiB go down and up without a change", async () => {
    const bytes = patternedBytes(10 * MIB);
    const upstream = site((request) => (request.method === "GET" ? new Response(bytes) : echo(request)));
    const { name } = await tunnel(upstream.port);

    const down = await (await visit(name, "/file")).arrayBuffer();
    const up = (await (await visit(name, "/file", { method: "PUT", body: bytes })).json()) as Seen;

    expect(digest(down)).toBe(digest(bytes));
    expect(up).toMatchObject({ length: bytes.length, digest: digest(bytes) });
  });

  test("250 requests at once are all held by the local site and answered", async () => {
    const held: Array<() => void> = [];
    let arrived = 0;
    const upstream = site((request) => {
      return new Promise<Response>((resolve) => {
        held.push(() => resolve(new Response(new URL(request.url).pathname)));
        arrived += 1;

        if (held.length === 250) {
          held.splice(0).forEach((release) => release());
        }
      });
    });
    const { name } = await tunnel(upstream.port);

    const answers = await Promise.all(
      Array.from({ length: 250 }, async (_, index) => {
        const earlier = Math.floor(index / 50) * 50;
        await waitFor(() => arrived >= earlier, `the first ${earlier} requests at the local site`);

        return textOf(await visit(name, `/n${index}`));
      }),
    );

    expect(answers).toEqual(Array.from({ length: 250 }, (_, index) => ({ status: 200, body: `/n${index}` })));
  });

  test("a chunked answer and a slow answer arrive whole", async () => {
    const chunked = createHttpSite(async (request, response) => {
      response.writeHead(200, { "content-type": "text/plain" });

      for (const part of ["one ", "two ", "three"]) {
        response.write(part);
        await Bun.sleep(request.url === "/slow" ? 700 : 1);
      }

      response.end();
    });

    await new Promise<void>((resolve) => chunked.listen(0, "127.0.0.1", resolve));
    closed.push(() => {
      chunked.closeAllConnections();
      chunked.close();
    });
    const { name } = await tunnel((chunked.address() as { port: number }).port);

    const quick = await textOf(await visit(name, "/quick"));
    const slow = await textOf(await visit(name, "/slow"));

    expect([quick.body, slow.body]).toEqual(["one two three", "one two three"]);
  });

  test("a WebSocket echoes text and bytes, and the close of the site arrives", async () => {
    const closes = new Inbox<number>();
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request, self) => (self.upgrade(request, { data: undefined }) ? undefined : new Response("no", { status: 404 })),
      websocket: {
        message(socket, message) {
          if (message === "close") {
            socket.close(4002, "done");
          } else {
            socket.send(message);
          }
        },
        close(_, code) {
          closes.push(code);
        },
      },
    });

    closed.push(() => void upstream.stop(true));
    const { name } = await tunnel(upstream.port!);

    const open = async () => {
      const socket = new WebSocket(`${server.wsUrl}/socket`, { headers: { host: server.hostOf(name) } } as never);
      const received = new Inbox<string | number[]>();
      const ended = new Inbox<{ code: number; reason: string }>();

      socket.binaryType = "arraybuffer";
      socket.onmessage = (event) => received.push(typeof event.data === "string" ? event.data : [...new Uint8Array(event.data as ArrayBuffer)]);
      socket.onclose = (event) => ended.push({ code: event.code, reason: event.reason });
      await new Promise((resolve, reject) => {
        socket.onopen = resolve;
        socket.onerror = reject;
      });

      return { socket, received, ended };
    };

    const first = await open();
    first.socket.send("hello");
    const text = await first.received.take("the text");
    first.socket.send(new Uint8Array([0, 1, 255]));
    const bytes = await first.received.take("the bytes");
    if (kind === "Blood") {
      first.socket.send("");
      expect(await first.received.take("the empty message")).toBe("");
    }

    first.socket.send("close");
    const ended = await first.ended.take("the close");
    await closes.take("the close at the site");
    const second = await open();
    second.socket.close(1000);
    await closes.take("the close of the visitor at the site");

    expect([text, bytes]).toEqual(["hello", [0, 1, 255]]);
    expect(ended).toEqual({ code: 4002, reason: "done" });
  });

  describe("on a second server, because one address may open only 20 tunnels a minute", () => {
    beforeAll(async () => {
      await server.stop();
      server = await serverOf(command());
    });

    test.each([
      [[], (port: number) => `127.0.0.1:${port}`],
      [["--host-header", "preserve"], (_: number, visitor: string) => visitor],
      [["--host-header", "site.example"], () => "site.example"],
    ] as const)("the site gets the host of %j", async (options, expected) => {
      const upstream = site(echo);
      const { name } = await tunnel(upstream.port, ...options);

      const seen = (await (await visit(name)).json()) as Seen;

      expect(seen.host).toBe(expected(upstream.port, server.hostOf(name)));
    });

    test("--auth lets the right password through and no other", async () => {
      const upstream = site(() => new Response("inside"));
      const { name } = await tunnel(upstream.port, "--auth", "ada:right-password");
      const login = (password: string) => ({ headers: { authorization: `Basic ${btoa(`ada:${password}`)}` } });

      const right = await textOf(await visit(name, "/", login("right-password")));
      const wrong = await textOf(await visit(name, "/", login("wrong-password")));
      const none = await textOf(await visit(name));

      expect(right).toEqual({ status: 200, body: "inside" });
      expect([wrong.status, none.status]).toEqual([401, 401]);
    });

    test("--name gives that name and a second client is told that it is in use", async () => {
      const upstream = site(() => new Response("named"));
      const wanted = uniqueName("docs");

      const first = await tunnel(upstream.port, "--name", wanted);
      const second = startClient(built, server.httpUrl, [`:${upstream.port}`, "--name", wanted]);
      await waitFor(() => second.stdout().includes("in use"), "the message about the name");

      expect(first.name).toBe(wanted);
      expect((await textOf(await visit(wanted))).body).toBe("named");
    });

    test("--qr draws a code under the address", async () => {
      const upstream = site(() => new Response("ok"));

      const { client } = await tunnel(upstream.port, "--qr");
      await waitFor(() => client.stdout().includes("Forwarding to"), "the last line of the greeting");

      expect(client.stdout()).toMatch(/[▀▄█]{10}/);
    });

    test("a local https site with its own certificate is reached by a local name only", async () => {
      const tls = { cert: Bun.file(certFiles("self").certFile), key: Bun.file(certFiles("self").keyFile) };
      const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, tls, fetch: () => new Response("sealed") });

      closed.push(() => void upstream.stop(true));
      const local = await tunnel(`https://localhost:${upstream.port}`);
      const other = await tunnel(`https://127.0.0.1:${upstream.port}`);

      const trusted = await textOf(await visit(local.name));
      const refused = await textOf(await visit(other.name));

      expect(trusted).toEqual({ status: 200, body: "sealed" });
      expect(refused.status).toBe(502);
    });

    test("nothing listens on the local port gives 502", async () => {
      const { name } = await tunnel(await freePort());

      const response = await visit(name);

      expect(response.status).toBe(502);
    });

    test("a wrong token ends the client with status 1 and says why", async () => {
      const client = startClient(built, server.httpUrl, [":8000"], "another-invented-token");

      const code = await client.exit();

      expect(code).toBe(1);
      expect(client.stdout()).toContain("The server refused the token. Run w-share config to set the right one.");
    });
  });
});

describe.each([
  ["Blood", () => `${built} serve`, []],
  ["Bun", () => bunServer, ["--name", "kept-name"]],
])("a restart of the %s server", (_, command, naming) => {
  test("the client comes back with the same address and closes the sockets of the old session", async () => {
    const port = await freePort();
    const domain = "restart.test";
    const start = async () => {
      const program = startProgram([...command().split(" "), "--domain", domain, "--port", String(port)], { W_SHARE_TOKEN: TOKEN });

      closed.push(program.stop);
      await waitFor(async () => (await fetch(`http://127.0.0.1:${port}/health`, { headers: { host: domain } }).catch(() => undefined))?.ok === true, "the server");

      return program;
    };
    const localCloses = new Inbox<number>();
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request, self) => (self.upgrade(request, { data: undefined }) ? undefined : new Response("back")),
      websocket: {
        open: (socket) => void socket.send("open"),
        message() {},
        close: (_, code) => localCloses.push(code),
      },
    });

    closed.push(() => void upstream.stop(true));
    const first = await start();
    const client = startClient(built, `http://127.0.0.1:${port}`, [`:${upstream.port}`, ...naming]);
    const name = await assigned(client);
    const visitor = new WebSocket(`ws://127.0.0.1:${port}/socket`, { headers: { host: `${name}.${domain}` } } as never);
    await new Promise((resolve) => (visitor.onmessage = resolve));

    await first.stop();
    const code = await localCloses.take("the local socket to close");
    await start();
    await waitFor(() => client.stdout().split("Assigned URL").length === 3, "the second address");

    expect(code).toBe(1001);
    expect(client.stdout().split(`//${name}.`).length).toBe(3);
    expect(client.stdout()).toContain("Trying again in");
    expect((await textOf(await fetch(`http://127.0.0.1:${port}/`, { headers: { host: `${name}.${domain}` } }))).body).toBe("back");
  });
});

const registered = (name = "amber"): Message => ({ type: "registered", subdomain: name, url: `https://${name}.fake.test` });

const request = (id: string, path: string, body?: Uint8Array): Message => ({
  type: "request",
  id,
  method: body ? "POST" : "GET",
  path,
  headers: {},
  ...(body ? { bodyBase64: Buffer.from(body).toString("base64") } : {}),
});

async function fake(options: { answersClose?: boolean } = {}): Promise<FakeServer> {
  const server = await startFakeServer(options);

  closed.push(server.stop);

  return server;
}

async function online(args: string[], options: { answersClose?: boolean } = {}) {
  const server = await fake(options);
  const client = startClient(built, server.url, args);
  const tunnel = await server.tunnels.take("the client to connect");

  await tunnel.messages.take("the login", (message) => message.type === "register");
  tunnel.send(registered());
  await assigned(client);

  return { server, client, tunnel };
}

const answerOf = (tunnel: Tunnel, id: string) => tunnel.messages.take(`the answer ${id}`, (message) => message.type === "response" && message.id === id);

async function ended(client: Client, signal: NodeJS.Signals) {
  const started = Date.now();

  client.child.kill(signal);
  const code = await client.exit();

  return { code, signal: client.child.signalCode, ms: Date.now() - started };
}

describe("the end of the client", () => {
  test("Ctrl-C says Disconnected, closes with 1000 and ends with status 130", async () => {
    const { client, tunnel } = await online([":8000"]);

    const result = await ended(client, "SIGINT");

    expect(result.code).toBe(130);
    expect((await tunnel.closes.take("the close frame")).code).toBe(1000);
    await waitFor(() => client.stdout().includes("Disconnected"), "the last line");
  });

  test("SIGTERM ends with status 143", async () => {
    const { client } = await online([":8000"]);

    const result = await ended(client, "SIGTERM");

    expect(result.code).toBe(143);
  });

  test("SIGHUP ends the client as it ends any program", async () => {
    const { client } = await online([":8000"]);

    const result = await ended(client, "SIGHUP");

    expect(result.signal).toBe("SIGHUP");
  });

  test("a server that does not answer the close holds the end for at most 5 seconds", async () => {
    const { client, tunnel } = await online([":8000"], { answersClose: false });

    const started = Date.now();
    client.child.kill("SIGINT");
    await tunnel.closes.take("the close frame");
    const result = await client.exit();
    const held = Date.now() - started;

    expect(result).toBe(130);
    expect(held).toBeGreaterThan(4_000);
    expect(held).toBeLessThan(7_000);
  }, 15_000);

  test("a second Ctrl-C ends at once", async () => {
    const { client, tunnel } = await online([":8000"], { answersClose: false });

    client.child.kill("SIGINT");
    await tunnel.closes.take("the close frame");
    const result = await ended(client, "SIGINT");

    expect(result.code).toBe(130);
    expect(result.ms).toBeLessThan(2_000);
  });

  test("Ctrl-C during the wait for the next try ends at once", async () => {
    const client = startClient(built, `http://127.0.0.1:${await freePort()}`, [":8000"]);
    await waitFor(() => client.stdout().includes("Trying again in 8 s"), "a long wait");

    const result = await ended(client, "SIGINT");

    expect(result.code).toBe(130);
    expect(result.ms).toBeLessThan(2_000);
    await waitFor(() => client.stdout().includes("Disconnected"), "the last line");
  });
});

describe("the end of a client that uses TLS", () => {
  test("Ctrl-C during the TLS handshake with the server says Disconnected and ends with status 130", async () => {
    let reached = 0;
    const open = new Set<Socket>();
    const silent = createServer((socket) => {
      reached += 1;
      open.add(socket);
      socket.on("error", () => {});
    });

    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    closed.push(() => {
      open.forEach((socket) => socket.destroy());
      silent.close();
    });
    const client = startClient(built, `https://localhost:${(silent.address() as { port: number }).port}`, [":8000"]);
    await waitFor(() => reached > 0, "the client to connect");

    const result = await ended(client, "SIGINT");

    expect([result.code, result.signal]).toEqual([130, null]);
    await waitFor(() => client.stdout().includes("Disconnected"), "the last line");
  });
});

describe("the order of the events", () => {
  test("what the server said before it closed is done before the end", async () => {
    const server = await fake();
    const client = startClient(built, server.url, [":8000"]);
    const first = await server.tunnels.take("the client to connect");

    await first.messages.take("the login");
    first.sendAndClose(registered("heron"));
    const second = await server.tunnels.take("the second connection", () => true, 20_000);
    const again = await second.messages.take("the second login");

    await waitFor(() => client.stdout().includes("connection was lost"), "the message");
    expect(client.stdout().indexOf("Assigned URL")).toBeGreaterThan(-1);
    expect(client.stdout().indexOf("Assigned URL")).toBeLessThan(client.stdout().indexOf("connection was lost"));
    expect(again.subdomain).toBe("heron");
  });
});

describe("one slow part does not stop the others", () => {
  test("a local site that stops reading does not hold other requests", async () => {
    const open = new Set<Socket>();
    const stuck = createServer((socket) => {
      open.add(socket);
      socket.on("error", () => {});
      socket.once("data", (head: Buffer) => {
        if (head.toString().startsWith("GET")) {
          socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
        } else {
          socket.pause();
        }
      });
    });

    await new Promise<void>((resolve) => stuck.listen(0, "127.0.0.1", resolve));
    closed.push(() => {
      open.forEach((socket) => socket.destroy());
      stuck.close();
    });
    const { tunnel } = await online([`:${(stuck.address() as { port: number }).port}`]);

    tunnel.send(request("deaf", "/deaf", patternedBytes(8 * MIB)));
    tunnel.send(...Array.from({ length: 20 }, (_, index) => request(`r${index}`, "/ok")));
    const answers = await Promise.all(Array.from({ length: 20 }, (_, index) => answerOf(tunnel, `r${index}`)));

    expect(answers.map((answer) => answer.status)).toEqual(Array(20).fill(200));
    expect(tunnel.messages.pending().some((message) => message.id === "deaf")).toBeFalse();
  });

  test("a server that stops reading is waited for and every answer arrives", async () => {
    const body = patternedBytes(8 * MIB);
    let asked = 0;
    let handedOver = 0;
    const counting = createHttpSite((_, response) => {
      asked += 1;
      response.end(body, () => (handedOver += 1));
    });

    await new Promise<void>((resolve) => counting.listen(0, "127.0.0.1", resolve));
    closed.push(() => {
      counting.closeAllConnections();
      counting.close();
    });
    const { client, tunnel } = await online([`:${(counting.address() as { port: number }).port}`]);

    tunnel.socket.pause();

    for (let index = 0; index < 24; index += 1) {
      tunnel.send(request(`big${index}`, "/big"));
      await Bun.sleep(100);
    }

    await waitFor(() => asked === 24, "the local site to get every request");
    await Bun.sleep(1_000);
    const running = client.child.exitCode === null;
    const takenWhileStopped = handedOver;
    tunnel.socket.resume();
    const answers = await Promise.all(Array.from({ length: 24 }, (_, index) => answerOf(tunnel, `big${index}`)));

    expect(running).toBeTrue();
    expect(takenWhileStopped).toBeLessThan(12);
    expect(answers.map((answer) => answer.status)).toEqual(Array(24).fill(200));
    expect(answers.every((answer) => digest(Buffer.from(answer.bodyBase64 as string, "base64")) === digest(body))).toBeTrue();
  });

  test("answers that end at the same moment all arrive when the server takes them slowly", async () => {
    const body = patternedBytes(8 * MIB);
    const lastBytes: Array<() => void> = [];
    let sent = 0;
    const together = createHttpSite((_, response) => {
      response.writeHead(200, { "content-length": body.length });
      response.write(body.subarray(0, -1), () => (sent += 1));
      lastBytes.push(() => response.end(body.subarray(-1)));
    });

    await new Promise<void>((resolve) => together.listen(0, "127.0.0.1", resolve));
    closed.push(() => {
      together.closeAllConnections();
      together.close();
    });
    const { tunnel } = await online([`:${(together.address() as { port: number }).port}`]);

    tunnel.socket.pause();
    tunnel.send(...Array.from({ length: 24 }, (_, index) => request(`big${index}`, "/big")));
    await waitFor(() => sent === 24, "the client to take all but the last bytes");
    await Bun.sleep(500);
    lastBytes.forEach((release) => release());
    await Bun.sleep(1_000);
    tunnel.socket.resume();
    const answers = await Promise.all(Array.from({ length: 24 }, (_, index) => answerOf(tunnel, `big${index}`)));

    expect(answers.map((answer) => answer.status)).toEqual(Array(24).fill(200));
    expect(answers.every((answer) => digest(Buffer.from(answer.bodyBase64 as string, "base64")) === digest(body))).toBeTrue();
  });

  test("Ctrl-C with answers that wait for the server ends the client in the normal way", async () => {
    const body = patternedBytes(8 * MIB);
    let handedOver = 0;
    const counting = createHttpSite((_, response) => response.end(body, () => (handedOver += 1)));

    await new Promise<void>((resolve) => counting.listen(0, "127.0.0.1", resolve));
    closed.push(() => {
      counting.closeAllConnections();
      counting.close();
    });
    const { client, tunnel } = await online([`:${(counting.address() as { port: number }).port}`]);

    tunnel.socket.pause();
    tunnel.send(...Array.from({ length: 6 }, (_, index) => request(`big${index}`, "/big")));
    await waitFor(() => handedOver === 6, "the client to take the answers");
    await Bun.sleep(500);
    const result = await ended(client, "SIGINT");

    expect(result.code).toBe(130);
    expect(result.ms).toBeLessThan(7_000);
    await waitFor(() => client.stdout().includes("Disconnected"), "the last line");
  }, 30_000);

  test("Ctrl-C ends a client whose server stopped reading", async () => {
    const upstream = site(() => new Response(patternedBytes(8 * MIB)));
    const { client, tunnel } = await online([`:${upstream.port}`], { answersClose: false });

    tunnel.socket.pause();
    tunnel.send(...Array.from({ length: 12 }, (_, index) => request(`big${index}`, "/big")));
    await Bun.sleep(1_000);
    const result = await ended(client, "SIGINT");

    expect(result.code).toBe(130);
    expect(result.ms).toBeLessThan(7_000);
  });

  test("a name lookup that never answers holds neither the tunnel nor Ctrl-C, and nothing typed reaches the shell", async () => {
    const server = await fake();
    const home = mkdtempSync(join(scratch, "hanging-"));
    const program = join(home, "run");

    await writeFile(
      program,
      `#!/bin/sh\nexport XDG_CONFIG_HOME="$HOME" NO_COLOR=1 PROBE_TOKEN=invented\nexec '${slowLookup}' lookup-that-hangs '${certFiles("ca").certFile}' '${server.url}' http://slow.example:8000\n`,
    );
    await chmod(program, 0o700);
    const session = openTerminal({ program, home }, "" as Question);
    const tunnel = await server.tunnels.take("the client to connect");
    await tunnel.messages.take("the login");
    const started = Date.now();
    tunnel.send(registered(), request("waits", "/waits"));
    tunnel.send({ type: "error", message: "something" });
    await waitFor(() => session.shown().includes("The server reported an error."), "the server line", 3_000);
    const answer = await answerOf(tunnel, "waits");
    const answeredAfter = Date.now() - started;
    tunnel.send(request("again", "/again"));
    await Bun.sleep(200);
    session.type("typed-early\r");
    await Bun.sleep(200);
    const ending = Date.now();
    session.type("\u0003");
    await waitFor(() => /done\r?\n/.test(session.shown()), "the client to end", 5_000);
    const endedAfter = Date.now() - ending;
    const [before, after] = await session.modes();

    expect(answer.status).toBe(502);
    expect(answeredAfter).toBeGreaterThan(9_000);
    expect(endedAfter).toBeLessThan(3_000);
    expect(session.shown()).toContain("Disconnected");
    expect(session.shown()).toContain("exit 130");
    expect(session.shown()).toContain("left[]");
    expect(after).toBe(before);
  }, 30_000);

  async function unread() {
    const server = await fake();
    const upstream = site(() => new Response("ok"));
    const command = [...clientCommand(built), "http", `:${upstream.port}`];
    const child = spawn("bash", ["-c", 'exec "$@" > >(read -r _ <&3)', "bash", ...command], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...clientEnvironment(server.url) },
      stdio: ["ignore", "ignore", "ignore", "pipe"],
    });
    const reader = child.stdio[3] as Writable;
    const stopReading = async () => {
      reader.end("\n");
      await Bun.sleep(200);
    };

    closed.push(() => {
      child.kill("SIGKILL");
      reader.destroy();
    });
    const tunnel = await server.tunnels.take("the client to connect");
    await tunnel.messages.take("the login");
    tunnel.send(registered());

    return { child, tunnel, stopReading };
  }

  async function answersMany(tunnel: Tunnel, prefix: string) {
    const ids = Array.from({ length: 2_000 }, (_, index) => `${prefix}${index}`);

    for (let start = 0; start < ids.length; start += 50) {
      const batch = ids.slice(start, start + 50);

      tunnel.send(...batch.map((id) => request(id, `/${id}/${"x".repeat(60)}`)));
      const answers = await Promise.all(batch.map((id) => answerOf(tunnel, id)));

      expect(answers.filter((answer) => answer.status !== 200).slice(0, 2).map((answer) => [answer.status, Buffer.from(answer.bodyBase64 as string, "base64").toString()])).toEqual([]);
    }
  }

  test("an output that nobody reads does not stop the tunnel", async () => {
    const { child, tunnel } = await unread();

    await answersMany(tunnel, "full");

    expect(child.exitCode).toBeNull();
  });

  test("a closed output and SIGPIPE do not end the client", async () => {
    const { child, tunnel, stopReading } = await unread();

    await stopReading();
    await answersMany(tunnel, "gone");
    child.kill("SIGPIPE");
    tunnel.send(request("after", "/after"));
    const answer = await answerOf(tunnel, "after");

    expect([answer.status, Buffer.from(answer.bodyBase64 as string, "base64").toString()]).toEqual([200, "ok"]);
    expect(child.exitCode).toBeNull();
  });
});

describe("the certificate of the server", () => {
  test("a certificate that cannot be checked ends the client before anything is sent", async () => {
    let received = 0;
    const open = new Set<Socket>();
    const listener = createTlsServer(
      { cert: await Bun.file(certFiles("self").certFile).text(), key: await Bun.file(certFiles("self").keyFile).text() },
      (socket) => socket.on("data", (bytes: Buffer) => (received += bytes.length)),
    );

    listener.on("connection", (socket) => open.add(socket));
    listener.on("tlsClientError", () => {});
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    closed.push(() => {
      open.forEach((socket) => socket.destroy());
      listener.close();
    });
    const client = startClient(built, `https://127.0.0.1:${(listener.address() as { port: number }).port}`, [":8000"]);

    const code = await client.exit();

    expect(code).toBe(1);
    expect(received).toBe(0);
    await waitFor(() => client.stdout().includes("The server certificate was refused."), "the message");
  });
});

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Browser } from "./browser.ts";
import { spawnClient, type RunningClient } from "./client.ts";
import { Inbox, judgesBunServer, spawnServer, TEST_TIMEOUT_MS, type ServerUnderTest } from "./harness.ts";
import { requestUpgrade } from "./raw-websocket.ts";
import { FakeTunnel } from "./tunnel.ts";
import { boundPort, digest, patternedBytes, type Upstream } from "./upstream.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

type SocketPath = { path: string };
type UpstreamClose = SocketPath & { code: number; reason: string };

const upstreamCloses = new Inbox<UpstreamClose>();

let server: ServerUnderTest;
let upstream: Upstream;
let client: RunningClient;

function startSocketUpstream(): Upstream {
  const listening = Bun.serve<SocketPath, never>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, bunServer) {
      if (bunServer.upgrade(request, { data: { path: new URL(request.url).pathname } })) {
        return undefined;
      }

      return new Response("not a websocket", { status: 400 });
    },
    websocket: {
      open(socket) {
        if (socket.data.path === "/greet") {
          socket.send("upstream speaks first");
        }
      },
      message(socket, message) {
        if (message === "close me") {
          socket.close(4001, "upstream is done");
          return;
        }

        socket.send(message);
      },
      close(socket, code, reason) {
        upstreamCloses.push({ path: socket.data.path, code, reason });
      },
    },
  });

  return { port: boundPort(listening), stop: () => void listening.stop(true) };
}

beforeAll(async () => {
  upstream = startSocketUpstream();
  server = await spawnServer();
  client = await spawnClient(server, { target: `127.0.0.1:${upstream.port}` });
});

afterAll(async () => {
  await client?.stop();
  await server?.stop();
  upstream?.stop();
});

function browse(path: string): Promise<Browser> {
  return Browser.open(server, { host: client.host, path });
}

describe("messages through the real client", () => {
  test("a text message is echoed as text", async () => {
    const browser = await browse("/echo-text");

    browser.socket.send("héllo ✓");

    expect(await browser.next()).toEqual({ kind: "text", text: "héllo ✓" });
    browser.socket.close();
  });

  test("a binary message is echoed as the same bytes", async () => {
    const browser = await browse("/echo-binary");

    browser.socket.send(new Uint8Array([0, 255, 1, 254]));

    expect(await browser.next()).toEqual({ kind: "binary", bytes: Buffer.from([0, 255, 1, 254]) });
    browser.socket.close();
  });

  test("a message the upstream sends first reaches a silent browser", async () => {
    const browser = await browse("/greet");

    const event = await browser.next();

    expect(event).toEqual({ kind: "text", text: "upstream speaks first" });
    browser.socket.close();
  });

  test("a 1 MB message crosses both ways intact", async () => {
    const sent = patternedBytes(1024 * 1024);
    const browser = await browse("/echo-large");

    browser.socket.send(sent);
    const event = await browser.next();

    expect(event.kind === "binary" && digest(event.bytes)).toBe(digest(sent));
    browser.socket.close();
  });

  test("a close by the upstream reaches the browser with its code and reason", async () => {
    const browser = await browse("/closed-by-upstream");

    browser.socket.send("close me");

    expect(await browser.next()).toEqual({ kind: "close", code: 4001, reason: "upstream is done" });
  });

  test("a close by the browser closes the upstream socket", async () => {
    const browser = await browse("/closed-by-browser");
    browser.socket.send("ready");
    await browser.next();

    browser.socket.close(4000, "browser is done");

    const closed = upstreamCloses.take("the upstream socket to close", (close) => close.path === "/closed-by-browser");
    await expect(closed).resolves.toBeDefined();
  });
});

describe("the tunnel side of a browser socket", () => {
  test("the upgrade is announced with its path, query and forwarded headers", async () => {
    const { tunnel, host } = await FakeTunnel.register(server);

    const browser = await Browser.open(server, { host, path: "/chat?room=1" });
    const opened = await tunnel.nextProxyOpen();

    expect(opened.path).toBe("/chat?room=1");
    expect(opened.headers["x-forwarded-host"]).toBe(host);
    expect(opened.headers.upgrade).toBeUndefined();
    expect(opened.headers.connection).toBeUndefined();
    browser.socket.close();
    await tunnel.close();
  });

  test("a browser that leaves is reported to the tunnel", async () => {
    const { tunnel, host } = await FakeTunnel.register(server);
    const browser = await Browser.open(server, { host, path: "/leaving" });
    const opened = await tunnel.nextProxyOpen();

    browser.socket.close();

    expect(await tunnel.expect("ws-proxy-close")).toMatchObject({ id: opened.id });
    await tunnel.close();
  });

  test("a tunnel that drops closes its browser sockets with 1011", async () => {
    const { tunnel, host } = await FakeTunnel.register(server);
    const browser = await Browser.open(server, { host, path: "/orphaned" });
    await tunnel.nextProxyOpen();

    await tunnel.close();

    expect(await browser.next()).toEqual({ kind: "close", code: 1011, reason: "Tunnel disconnected" });
  });
});

describe("subprotocols", () => {
  test("the offered subprotocols are passed to the tunnel", async () => {
    const { tunnel, host } = await FakeTunnel.register(server);

    const { connection } = await requestUpgrade(server.port, {
      host,
      path: "/sub",
      headers: ["Sec-WebSocket-Protocol: chat, superchat"],
    });
    const opened = await tunnel.nextProxyOpen();

    expect(opened.headers["sec-websocket-protocol"]).toBe("chat, superchat");
    connection.destroy();
    await tunnel.close();
  });

  test.if(judgesBunServer)("Bun only: the first offered subprotocol is accepted before the upstream chooses", async () => {
    const { tunnel, host } = await FakeTunnel.register(server);

    const { connection, response } = await requestUpgrade(server.port, {
      host,
      path: "/sub-accepted",
      headers: ["Sec-WebSocket-Protocol: chat, superchat"],
    });

    expect(response.headers).toContainEqual(["Sec-WebSocket-Protocol", "chat"]);
    connection.destroy();
    await tunnel.close();
  });
});

describe("another tunnel cannot touch a browser socket", () => {
  test.skipIf(judgesBunServer)("its data for that socket is ignored", async () => {
    const owner = await FakeTunnel.register(server);
    const other = await FakeTunnel.register(server);
    const browser = await Browser.open(server, { host: owner.host, path: "/owned-data" });
    const opened = await owner.tunnel.nextProxyOpen();
    const data = (text: string) => ({
      type: "ws-proxy-data",
      id: opened.id,
      dataBase64: Buffer.from(text).toString("base64"),
      isBinary: false,
    });

    other.tunnel.send(data("intruder"));
    await other.tunnel.settle();
    owner.tunnel.send(data("owner"));

    expect(await browser.next()).toEqual({ kind: "text", text: "owner" });
    browser.socket.close();
  });

  test.skipIf(judgesBunServer)("its close for that socket is ignored", async () => {
    const owner = await FakeTunnel.register(server);
    const other = await FakeTunnel.register(server);
    const browser = await Browser.open(server, { host: owner.host, path: "/owned-close" });
    const opened = await owner.tunnel.nextProxyOpen();

    other.tunnel.send({ type: "ws-proxy-close", id: opened.id, code: 4003, reason: "intruder" });
    await other.tunnel.settle();
    owner.tunnel.send({ type: "ws-proxy-close", id: opened.id, code: 4004, reason: "owner" });

    expect(await browser.next()).toEqual({ kind: "close", code: 4004, reason: "owner" });
  });
});

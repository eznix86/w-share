import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { connect, createServer as createTcpServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { createServer as createTlsServer } from "node:tls";
import { assigned, programs, stopPrograms } from "../e2e/client-under-test.ts";
import { freePort, spawnServer, startProgram, TOKEN, waitFor, type ServerUnderTest } from "../e2e/harness.ts";
import { startHttpUpstream } from "../e2e/upstream.ts";
import { certFiles, makeCertificates, type CertName } from "../localtls/e2e/certificates.ts";
import { cleanUp, onCleanup, run, scratch } from "../localtls/e2e/sandbox.ts";

setDefaultTimeout(60_000);

const WORKSPACE = join(import.meta.dir, "..");
const probe = join(scratch, "client-live-probe");
const built = join(scratch, "w");

process.env.HOME = scratch;
process.env.XDG_CONFIG_HOME = scratch;

const environment = { HOME: scratch, XDG_CONFIG_HOME: scratch, NO_COLOR: "1", PROBE_TOKEN: TOKEN };

beforeAll(async () => {
  const workspace = await Bun.file(join(WORKSPACE, "workspace.blood")).text();
  const version = /toolchain: "([^"]+)"/.exec(workspace)![1];
  const blood = Bun.which("mise") ? [Bun.which("mise")!, "x", `github:anomalyco/blood@${version}`, "--", "blood"] : ["blood"];
  const build = (target: string, out: string) => run([...blood, "build", target, "--release", "-o", out], WORKSPACE);

  await build("client_live/probe", probe);
  await build("w.main", built);
  await makeCertificates();
}, 900_000);

afterAll(async () => {
  await stopPrograms();
  cleanUp();
});

async function front(server: ServerUnderTest, cert: CertName): Promise<{ port: number; arrived: () => number }> {
  let arrived = 0;
  const sockets = new Set<Socket>();
  const listener: Server = createTlsServer(
    { cert: await Bun.file(certFiles(cert).certFile).text(), key: await Bun.file(certFiles(cert).keyFile).text() },
    (visitor) => {
      const upstream = connect(server.port, "127.0.0.1");

      sockets.add(visitor).add(upstream);
      visitor.on("data", (bytes: Buffer) => (arrived += bytes.length));
      visitor.on("error", () => upstream.destroy());
      upstream.on("error", () => visitor.destroy());
      visitor.pipe(upstream).pipe(visitor);
    },
  );
  listener.on("tlsClientError", () => {});
  const port = await freePort();

  await new Promise<void>((resolve) => listener.listen(port, "127.0.0.1", resolve));
  onCleanup(() => {
    listener.close();
    sockets.forEach((socket) => socket.destroy());
  });

  return { port, arrived: () => arrived };
}

function client(server: string, target: number) {
  const program = startProgram([probe, "run", certFiles("ca").certFile, server, `:${target}`], environment);

  programs.add(program);

  return program;
}

describe("a whole session over wss", () => {
  let server: ServerUnderTest;

  beforeAll(async () => {
    const before = process.env.W_SHARE_E2E_SERVER;

    process.env.W_SHARE_E2E_SERVER = `${built} serve`;
    server = await spawnServer();

    if (before === undefined) {
      delete process.env.W_SHARE_E2E_SERVER;
    } else {
      process.env.W_SHARE_E2E_SERVER = before;
    }
  });

  afterAll(() => server.stop());

  test("a GET and a WebSocket go through a server with a good certificate", async () => {
    const upstream = startHttpUpstream(() => new Response("from the local site"));
    onCleanup(upstream.stop);
    const sockets = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request, self) => (self.upgrade(request) ? undefined : new Response("plain")),
      websocket: { message: (socket, message) => void socket.send(`echo ${message}`) },
    });
    onCleanup(() => sockets.stop(true));
    const proxy = await front(server, "good");

    for (const [target, check] of [
      [upstream.port, "http"],
      [sockets.port!, "websocket"],
    ] as const) {
      const tunnel = client(`https://localhost:${proxy.port}`, target);
      const name = await assigned(tunnel);

      if (check === "http") {
        const response = await fetch(`${server.httpUrl}/`, { headers: { host: server.hostOf(name) } });

        expect([response.status, await response.text()]).toEqual([200, "from the local site"]);
      } else {
        const socket = new WebSocket(`${server.wsUrl}/chat`, { headers: { host: server.hostOf(name) } } as never);
        const heard = new Promise<string>((resolve) => (socket.onmessage = (event) => resolve(String(event.data))));

        socket.onopen = () => socket.send("hello");

        expect(await heard).toBe("echo hello");
        socket.close();
      }
    }

    expect(proxy.arrived()).toBeGreaterThan(0);
  });

  test.each(["self", "wrong", "expired"] as const)("a server with the %s certificate gets no byte of the token", async (cert) => {
    const proxy = await front(server, cert);
    const tunnel = client(`https://127.0.0.1:${proxy.port}`, 1);

    expect(await tunnel.child.exited).toBe(1);
    expect(tunnel.output()).toContain("certificate");
    expect(proxy.arrived()).toBe(0);
  });
});

test("a list of certificates that cannot be loaded ends the command before any connection", async () => {
  let connections = 0;
  const listener = createTcpServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  const port = await freePort();

  await new Promise<void>((resolve) => listener.listen(port, "127.0.0.1", resolve));
  onCleanup(() => listener.close());
  const broken = join(scratch, "no-certificates.pem");

  await writeFile(broken, "no certificate");
  const tunnel = startProgram([probe, "run", broken, `https://127.0.0.1:${port}`, ":1"], environment);

  programs.add(tunnel);

  expect(await tunnel.child.exited).toBe(1);
  expect(tunnel.output()).toContain("error: The certificates of this computer could not be loaded");
  expect(connections).toBe(0);
});

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { connect, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { createServer as createTlsServer } from "node:tls";
import { freePort, spawnServer, startProgram, TOKEN, uniqueName, waitFor, type ChildProgram, type ServerUnderTest } from "../e2e/harness.ts";
import { certFiles, makeCertificates, type CertName } from "../localtls/e2e/certificates.ts";
import { cleanUp, onCleanup, run, scratch } from "../localtls/e2e/sandbox.ts";

setDefaultTimeout(60_000);

const WORKSPACE = join(import.meta.dir, "..");
const probe = join(scratch, "server-wire-probe");
const blood = join(scratch, "w-server");
const bunServer = process.env.W_SHARE_BUN_SERVER ?? "bun run index.ts serve";

beforeAll(async () => {
  const workspace = await Bun.file(join(WORKSPACE, "workspace.blood")).text();
  const version = /toolchain: "([^"]+)"/.exec(workspace)![1];
  const build = (target: string, out: string) =>
    run(["mise", "x", `github:anomalyco/blood@${version}`, "--", "blood", "build", target, "--release", "-o", out], WORKSPACE);

  await build("server_wire/probe", probe);
  await build("w.main", blood);
  await makeCertificates();
}, 600_000);

afterAll(cleanUp);

type Client = { server: string; token?: string; name?: string; pingMs?: number; silenceMs?: number };

function client(options: Client): ChildProgram {
  const command = [probe, options.server, certFiles("ca").certFile, options.name ?? "-", String(options.pingMs ?? 30_000), String(options.silenceMs ?? 120_000)];
  const program = startProgram(command, { PROBE_TOKEN: options.token ?? TOKEN });

  onCleanup(() => program.child.kill("SIGKILL"));

  return program;
}

const lines = (program: ChildProgram) => program.stdout().split("\n").filter(Boolean);

async function line(program: ChildProgram, start: string): Promise<string> {
  await waitFor(() => lines(program).some((text) => text.startsWith(start)), `the probe to say "${start}"`);

  return lines(program).find((text) => text.startsWith(start))!;
}

async function subdomainOf(program: ChildProgram): Promise<string> {
  return (await line(program, "registered ")).split(" ")[1]!;
}

async function answered(server: ServerUnderTest, subdomain: string, path = "/hello"): Promise<string> {
  const response = await fetch(`${server.httpUrl}${path}`, { headers: { host: server.hostOf(subdomain), connection: "close" } });

  return response.text();
}

type Front = { port: number; arrived: () => number; freeze: () => void };

async function tapped(port: number): Promise<{ port: number; raw: () => Buffer }> {
  const chunks: Buffer[] = [];
  const open = new Set<Socket>();
  const tap = createServer((visitor) => {
    const upstream = connect(port, "127.0.0.1");

    for (const socket of [visitor, upstream]) {
      open.add(socket);
      socket.on("error", () => socket.destroy());
    }
    visitor.on("data", (bytes: Buffer) => chunks.push(bytes));
    visitor.pipe(upstream).pipe(visitor);
  });
  const tapPort = await freePort();
  await new Promise<void>((resolve) => tap.listen(tapPort, "127.0.0.1", resolve));
  onCleanup(() => {
    tap.close();
    open.forEach((socket) => socket.destroy());
  });

  return { port: tapPort, raw: () => Buffer.concat(chunks) };
}

function expectOnlyTlsOnTheWire(raw: Buffer) {
  expect(raw[0]).toBe(0x16);
  for (const readable of [TOKEN, "register", "Upgrade", "GET /"]) expect(raw.includes(readable)).toBe(false);
}

async function front(server: ServerUnderTest, host: string, tls?: { cert: CertName; onlyTls12?: boolean }): Promise<Front> {
  let arrived = 0;
  const open = new Set<Socket>();
  const pass = (visitor: Socket) => {
    const upstream = connect(server.port, "127.0.0.1");

    for (const socket of [visitor, upstream]) {
      open.add(socket);
      socket.on("error", () => socket.destroy());
    }
    visitor.on("data", (bytes: Buffer) => (arrived += bytes.length));
    visitor.pipe(upstream).pipe(visitor);
  };
  const listener: Server = tls
    ? createTlsServer(
        {
          cert: await Bun.file(certFiles(tls.cert).certFile).text(),
          key: await Bun.file(certFiles(tls.cert).keyFile).text(),
          ...(tls.onlyTls12 ? { maxVersion: "TLSv1.2" as const } : {}),
        },
        pass,
      )
    : createServer(pass);

  listener.on("tlsClientError", () => {});
  const port = await freePort();
  await new Promise<void>((resolve) => listener.listen(port, host, resolve));
  onCleanup(() => {
    listener.close();
    open.forEach((socket) => socket.destroy());
  });

  return { port, arrived: () => arrived, freeze: () => open.forEach((socket) => socket.unpipe().pause()) };
}

describe.each([
  ["Blood", () => `${blood} serve`],
  ["Bun", () => bunServer],
] as const)("against the %s server", (_, command) => {
  async function start(): Promise<ServerUnderTest> {
    process.env.W_SHARE_E2E_SERVER = command();
    const server = await spawnServer();

    onCleanup(() => void server.stop());

    return server;
  }

  test("logs in, answers a request and stops on Ctrl-C", async () => {
    const server = await start();
    const program = client({ server: server.httpUrl });
    const subdomain = await subdomainOf(program);

    const text = await answered(server, subdomain);
    program.child.kill("SIGINT");

    expect(text).toBe("probe GET /hello");
    expect(await line(program, "end ")).toStartWith("end stopped");
    expect(await program.child.exited).toBe(0);
    await server.stop();
  });

  test("ends on a wrong token", async () => {
    const server = await start();

    const program = client({ server: server.httpUrl, token: `${TOKEN}-wrong` });

    expect(await line(program, "end ")).toStartWith("end Outcome.TokenRefused");
    await server.stop();
  });

  test("ends on a name that is in use", async () => {
    const server = await start();
    const name = uniqueName("wire");
    const first = client({ server: server.httpUrl, name });
    await subdomainOf(first);

    const second = client({ server: server.httpUrl, name });

    expect(await line(second, "end ")).toStartWith("end Outcome.NameInUse");
    first.child.kill("SIGKILL");
    await server.stop();
  });

  test("keeps the session alive with its ping and reports a server that stops", async () => {
    const server = await start();
    const program = client({ server: server.httpUrl, pingMs: 500, silenceMs: 2_000 });
    const subdomain = await subdomainOf(program);
    await Bun.sleep(5_000);

    const text = await answered(server, subdomain, "/after");
    const before = lines(program).filter((each) => each.startsWith("end "));
    await server.stop();

    expect(text).toBe("probe GET /after");
    expect(before).toEqual([]);
    expect(await line(program, "end ")).toStartWith("end Outcome.ConnectionLost");
  });

  test("ends on a server that goes silent", async () => {
    const server = await start();
    const proxy = await front(server, "127.0.0.1");
    const program = client({ server: `http://127.0.0.1:${proxy.port}`, pingMs: 500, silenceMs: 2_000 });
    await subdomainOf(program);

    proxy.freeze();

    expect(await line(program, "end ")).toStartWith("end Outcome.ServerSilent");
    await server.stop();
  });

  test("goes on with the next address when the first refuses", async () => {
    const server = await start();
    const proxy = await front(server, "::1");

    const program = client({ server: `http://localhost:${proxy.port}` });
    const subdomain = await subdomainOf(program);

    expect(await answered(server, subdomain)).toBe("probe GET /hello");
    program.child.kill("SIGKILL");
    await server.stop();
  });

  test("talks over wss to a server with a good certificate", async () => {
    const server = await start();
    const proxy = await front(server, "127.0.0.1", { cert: "good" });

    const program = client({ server: `https://localhost:${proxy.port}` });
    const subdomain = await subdomainOf(program);

    expect(await answered(server, subdomain)).toBe("probe GET /hello");
    program.child.kill("SIGINT");
    expect(await line(program, "end ")).toStartWith("end stopped");
    await server.stop();
  });

  test.each(["expired", "self", "wrong"] as const)("sends nothing over wss to the %s certificate", async (cert) => {
    const server = await start();
    const proxy = await front(server, "127.0.0.1", { cert });
    const wire = await tapped(proxy.port);

    const program = client({ server: `https://127.0.0.1:${wire.port}` });

    expect(await line(program, "end ")).toStartWith("end Outcome.CertificateRefused");
    expect(proxy.arrived()).toBe(0);
    expectOnlyTlsOnTheWire(wire.raw());
    await server.stop();
  });

  test("ends on a server that offers only TLS 1.2", async () => {
    const server = await start();
    const proxy = await front(server, "127.0.0.1", { cert: "good", onlyTls12: true });
    const wire = await tapped(proxy.port);

    const program = client({ server: `https://127.0.0.1:${wire.port}` });

    expect(await line(program, "end ")).toStartWith("end Outcome.NoSecureConnection");
    expect(proxy.arrived()).toBe(0);
    expectOnlyTlsOnTheWire(wire.raw());
    await server.stop();
  });

  test("ends on a server that does not speak TLS", async () => {
    const server = await start();

    const wire = await tapped(server.port);

    const program = client({ server: `https://127.0.0.1:${wire.port}` });

    expect(await line(program, "end ")).toStartWith("end Outcome.NoSecureConnection");
    expectOnlyTlsOnTheWire(wire.raw());
    await server.stop();
  });
});

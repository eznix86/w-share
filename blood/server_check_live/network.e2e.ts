import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { connect, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { createServer as createTlsServer } from "node:tls";
import { freePort, spawnServer, TOKEN, type ServerUnderTest } from "../e2e/harness.ts";
import { certFiles, makeCertificates, type CertName } from "../localtls/e2e/certificates.ts";
import { cleanUp, onCleanup, run, scratch } from "../localtls/e2e/sandbox.ts";
import { open, type Question } from "../prompts/e2e/session.ts";

setDefaultTimeout(60_000);

const WORKSPACE = join(import.meta.dir, "..");
const probe = join(scratch, "server-check-probe");
const blood = join(scratch, "w");
const bunServer = process.env.W_SHARE_BUN_SERVER ?? "bun run index.ts serve";
const NOWHERE = "http://127.0.0.1:1";

process.env.HOME = scratch;
process.env.XDG_CONFIG_HOME = scratch;

beforeAll(async () => {
  const workspace = await Bun.file(join(WORKSPACE, "workspace.blood")).text();
  const version = /toolchain: "([^"]+)"/.exec(workspace)![1];
  const tool = process.env.BLOOD_COMMAND?.split(" ") ?? ["mise", "x", `github:anomalyco/blood@${version}`, "--", "blood"];
  const build = (target: string, out: string) => run([...tool, "build", target, "--release", "-o", out], WORKSPACE);

  await build("server_check_live/probe", probe);
  await build("w.main", blood);
  await makeCertificates();
}, 600_000);

afterAll(cleanUp);

type Checked = { reach: string; login: string; ms: number };

async function check(server: string, token = TOKEN, roots = certFiles("ca").certFile): Promise<Checked> {
  const started = Date.now();
  const child = Bun.spawn([probe, "check", roots, server], {
    env: { HOME: scratch, XDG_CONFIG_HOME: scratch, PROBE_TOKEN: token },
    stdout: "pipe",
    stderr: "pipe",
  });
  onCleanup(() => child.kill("SIGKILL"));
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  const found = out.match(/^reach Reach\.(.+)\nlogin Login\.(.+)\n$/);
  if (code !== 0 || !found) throw new Error(`probe exited ${code}: ${out}${err}`);

  return { reach: found[1]!, login: found[2]!, ms: Date.now() - started };
}

type Listening = { port: number; arrived: () => number };

async function listen(
  onVisitor: (visitor: Socket) => void,
  tls?: { cert: CertName; onlyTls12?: boolean },
): Promise<Listening> {
  let arrived = 0;
  const open = new Set<Socket>();
  const accept = (visitor: Socket) => {
    open.add(visitor);
    visitor.on("error", () => visitor.destroy());
    visitor.on("data", (bytes: Buffer) => (arrived += bytes.length));
    onVisitor(visitor);
  };
  const listener: Server = tls
    ? createTlsServer(
        {
          cert: await Bun.file(certFiles(tls.cert).certFile).text(),
          key: await Bun.file(certFiles(tls.cert).keyFile).text(),
          ...(tls.onlyTls12 ? { maxVersion: "TLSv1.2" as const } : {}),
        },
        accept,
      )
    : createServer(accept);

  listener.on("tlsClientError", () => {});
  const port = await freePort();
  await new Promise<void>((resolve) => listener.listen(port, "127.0.0.1", resolve));
  onCleanup(() => {
    listener.close();
    open.forEach((socket) => socket.destroy());
  });

  return { port, arrived: () => arrived };
}

const front = (server: ServerUnderTest, tls: { cert: CertName; onlyTls12?: boolean }) =>
  listen((visitor) => {
    const upstream = connect(server.port, "127.0.0.1");
    upstream.on("error", () => upstream.destroy());
    onCleanup(() => upstream.destroy());
    visitor.pipe(upstream).pipe(visitor);
  }, tls);

const answering = (response: string) =>
  listen((visitor) => {
    visitor.once("data", () => visitor.end(response));
  });

type Terminal = { home: string; settings: string; session: ReturnType<typeof open> };

async function terminal(command: string[]): Promise<Terminal> {
  const home = await mkdtemp(join(scratch, "home-"));
  const program = join(home, "run");
  const words = command.map((word) => `'${word}'`).join(" ");
  await writeFile(program, `#!/bin/sh\nexport XDG_CONFIG_HOME="$HOME" https_proxy=${NOWHERE} HTTPS_PROXY=${NOWHERE}\nexec ${words}\n`);
  await chmod(program, 0o700);
  const session = open({ program, home }, "" as Question);

  return { home, settings: join(home, ".config", "w-share", "config.json"), session };
}

async function answer(session: ReturnType<typeof open>, server: string, token?: string): Promise<void> {
  await session.until(/Your w-share server URL/);
  session.type(`${server}\r`);
  if (token === undefined) return;
  await session.until(/Your Auth token: /);
  session.type(`${token}\r`);
}

const config = () => [blood, "config"];

describe.each([
  ["Blood", () => `${blood} serve`],
  ["Bun", () => bunServer],
] as const)("against the %s server", (_, command) => {
  let server: ServerUnderTest;

  beforeAll(async () => {
    process.env.W_SHARE_E2E_SERVER = command();
    server = await spawnServer();
    onCleanup(() => void server.stop());
  });

  afterAll(() => server.stop());

  test("reaches it and takes the right token", async () => {
    const found = await check(server.httpUrl);

    expect([found.reach, found.login]).toEqual(["Reached", "Accepted"]);
  });

  test("refuses a wrong token", async () => {
    const found = await check(server.httpUrl, `${TOKEN}-wrong`);

    expect([found.reach, found.login]).toEqual(["Reached", "Rejected"]);
  });

  test("takes a ws address with the path of the tunnel, and any path of an http address", async () => {
    const ws = await check(`${server.wsUrl}/ws`);
    const prefixed = await check(`${server.httpUrl}/prefix`);

    expect([ws.reach, ws.login, prefixed.reach, prefixed.login]).toEqual(["Reached", "Accepted", "Reached", "Accepted"]);
  });

  test("calls a ws address without the path a wrong address", async () => {
    const found = await check(server.wsUrl);

    expect([found.reach, found.login]).toEqual(["Reached", "WrongAddress"]);
  });

  test("takes a server with a good certificate", async () => {
    const proxy = await front(server, { cert: "good" });

    const found = await check(`https://localhost:${proxy.port}`);

    expect([found.reach, found.login]).toEqual(["Reached", "Accepted"]);
  });

  test("sends nothing to a server with a self-signed certificate", async () => {
    const proxy = await front(server, { cert: "self" });

    const found = await check(`https://localhost:${proxy.port}`);

    expect([found.reach, found.login]).toEqual(["CertificateRefused", "CertificateRefused"]);
    expect(proxy.arrived()).toBe(0);
  });

  test("names TLS as the reason for a server without TLS 1.3", async () => {
    const proxy = await front(server, { cert: "good", onlyTls12: true });

    const found = await check(`https://localhost:${proxy.port}`);

    expect([found.reach, found.login]).toEqual(["NoSecureConnection", "NoSecureConnection"]);
    expect(proxy.arrived()).toBe(0);
  });

  test("saves the server and the token after the questions", async () => {
    const { session, settings } = await terminal(config());

    await answer(session, server.httpUrl, TOKEN);
    const [before, after] = await session.modes();

    expect(session.shown()).toContain(`Saved config to ${settings}`);
    expect(session.shown()).toContain("exit 0");
    expect(session.shown()).not.toContain(TOKEN);
    expect(JSON.parse(await readFile(settings, "utf8"))).toEqual({ server: server.httpUrl, token: TOKEN });
    expect((await stat(settings)).mode & 0o777).toBe(0o600);
    expect(after).toBe(before);
  });

  test("saves nothing after a wrong token", async () => {
    const { session, settings } = await terminal(config());

    await answer(session, server.httpUrl, `${TOKEN}-wrong`);
    const [before, after] = await session.modes();

    expect(session.shown()).toContain("Token authentication failed: The server rejected the token");
    expect(session.shown()).toContain("exit 1");
    expect(existsSync(settings)).toBe(false);
    expect(after).toBe(before);
  });

  test("saves a server behind a good certificate", async () => {
    const proxy = await front(server, { cert: "good" });
    const address = `https://localhost:${proxy.port}`;
    const { session, settings } = await terminal([probe, "setup", certFiles("ca").certFile]);

    await answer(session, address, TOKEN);
    await session.modes();

    expect(JSON.parse(await readFile(settings, "utf8"))).toEqual({ server: address, token: TOKEN });
  });
});

describe("against a server that is not one", () => {
  const refused = [
    ["self-signed", { cert: "self" }, "The certificate of the server was not accepted"],
    ["TLS 1.2 only", { cert: "good", onlyTls12: true }, "The server must speak TLS 1.3"],
  ] as const;

  test.each(refused)("config with the built program and a %s server says why and saves nothing", async (_, tls, reason) => {
    const proxy = await listen((visitor) => visitor.end("HTTP/1.1 200 OK\r\n\r\n"), tls);
    const { session, settings } = await terminal(config());

    await answer(session, `https://localhost:${proxy.port}`);
    const [before, after] = await session.modes();

    expect(session.shown()).toContain(reason);
    expect(session.shown()).toContain("exit 1");
    expect(session.shown()).not.toContain("Auth token");
    expect(proxy.arrived()).toBe(0);
    expect(existsSync(settings)).toBe(false);
    expect(after).toBe(before);
  });

  test("says that nothing listens", async () => {
    const found = await check(NOWHERE);

    expect([found.reach, found.login]).toEqual(["Unreachable", "Unreachable"]);
  });

  test("gives a server that never answers ten seconds for each check", async () => {
    const silent = await listen(() => {});

    const found = await check(`http://127.0.0.1:${silent.port}`);

    expect({ reach: found.reach, login: found.login }).toEqual({ reach: "TimedOut", login: "TimedOut" });
    expect(found.ms).toBeGreaterThan(19_000);
    expect(found.ms).toBeLessThan(25_000);
  });

  test("leaves the terminal as it was when a lookup hangs, with nothing of an early token for the shell", async () => {
    const { session } = await terminal([probe, "setup-with-a-lookup-that-hangs", certFiles("ca").certFile]);

    await answer(session, "http://hang.test:1");
    await session.until(/Checking server reachability/);
    session.type(`${TOKEN}\r${TOKEN}`);
    await session.until(/the lookup of the server name did not answer/);
    const [before, after] = await session.modes();

    expect(session.shown()).toContain("left[]");
    expect(session.shown()).not.toContain(TOKEN);
    expect(after).toBe(before);
  });

  test("says that the certificates of this computer could not be loaded, before any connection", async () => {
    const untouched = await listen((visitor) => visitor.destroy(), { cert: "good" });
    const broken = join(scratch, "no-certificates.pem");
    await writeFile(broken, "no certificate");

    const found = await check(`https://localhost:${untouched.port}`, TOKEN, broken);

    expect([found.reach, found.login]).toEqual(["NoCertificates", "NoCertificates"]);
    expect(untouched.arrived()).toBe(0);
  });

  test("does not follow a redirect", async () => {
    const target = await answering("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
    const redirect = await answering(`HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:${target.port}/\r\nContent-Length: 0\r\n\r\n`);

    const found = await check(`http://127.0.0.1:${redirect.port}`);

    expect([found.reach, found.login]).toEqual(["Refused { status: 302 }", "WrongAddress"]);
    expect(target.arrived()).toBe(0);
  });

  test("gives the status of a server that fails", async () => {
    const broken = await answering("HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\n\r\n");

    const found = await check(`http://127.0.0.1:${broken.port}`);

    expect(found.reach).toBe("Refused { status: 500 }");
  });

  test("reads the status of a page that is longer than the limit", async () => {
    const long = await answering(`HTTP/1.1 200 OK\r\nContent-Length: 1000000\r\n\r\n${"x".repeat(1_000_000)}`);

    const found = await check(`http://127.0.0.1:${long.port}`);

    expect(found.reach).toBe("Reached");
  });

  test.each(["http", "https"])("ends an %s check at once on Ctrl-C, with exit code 1 and the terminal as it was", async (scheme) => {
    const silent = await listen(() => {});
    const { session, settings } = await terminal(config());
    await answer(session, `${scheme}://127.0.0.1:${silent.port}`);
    await session.until(/Checking server reachability/);
    await Bun.sleep(500);
    const started = Date.now();

    session.type("\u0003");
    const [before, after] = await session.modes();

    expect(Date.now() - started).toBeLessThan(3_000);
    expect(session.shown()).toContain("Cancelled");
    expect(session.shown()).toContain("exit 1");
    expect(existsSync(settings)).toBe(false);
    expect(after).toBe(before);
  });

  test("still cancels at the token question after a check", async () => {
    const good = await answering("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
    const { session, settings } = await terminal(config());
    await answer(session, `http://127.0.0.1:${good.port}`);
    await session.until(/Your Auth token: /);

    session.type("\u0003");
    const [before, after] = await session.modes();

    expect(session.shown()).toContain("Cancelled");
    expect(session.shown()).toContain("exit 1");
    expect(existsSync(settings)).toBe(false);
    expect(after).toBe(before);
  });

  test("http with no saved settings runs the same setup first", async () => {
    const { session, settings } = await terminal([blood, "http", ":1"]);
    const silent = await answering("HTTP/1.1 500 Nope\r\nContent-Length: 0\r\n\r\n");

    await answer(session, `http://127.0.0.1:${silent.port}`);
    await session.modes();

    expect(session.shown()).toContain("Server returned HTTP 500");
    expect(session.shown()).toContain("exit 1");
    expect(existsSync(settings)).toBe(false);
  });
});

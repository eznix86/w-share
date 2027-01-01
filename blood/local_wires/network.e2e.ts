import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { certFiles, makeCertificates } from "../localtls/e2e/certificates.ts";
import { cleanUp, onCleanup, run, scratch } from "../localtls/e2e/sandbox.ts";
import { site as tlsSite } from "../local_wire/e2e/sites.ts";

setDefaultTimeout(120_000);

const WORKSPACE = join(import.meta.dir, "..");
const probe = join(scratch, "local-wires-probe");
const STALL_MS = 600;

beforeAll(async () => {
  const workspace = await Bun.file(join(WORKSPACE, "workspace.blood")).text();
  const version = /toolchain: "([^"]+)"/.exec(workspace)![1];
  await run(["mise", "x", `github:anomalyco/blood@${version}`, "--", "blood", "build", "local_wires/probe", "--release", "-o", probe], WORKSPACE);
  await makeCertificates();
}, 600_000);

afterAll(cleanUp);

async function* lines(stream: ReadableStream<Uint8Array>) {
  let rest = "";
  for await (const chunk of stream) {
    const parts = (rest + new TextDecoder().decode(chunk)).split("\n");
    rest = parts.pop()!;
    yield* parts;
  }
}

async function site(behaviour: "live" | "deaf") {
  const child = Bun.spawn(["bun", join(import.meta.dir, "e2e/site.ts"), behaviour], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  onCleanup(() => child.kill());
  const first = await lines(child.stdout).next();
  return {
    port: Number(first.value),
    release: () => {
      child.stdin.write("go\n");
      child.stdin.flush();
    },
    stop: () => child.kill(),
    stall: () => {
      child.kill("SIGSTOP");
      setTimeout(() => child.kill("SIGCONT"), STALL_MS);
    },
  };
}

async function drive(scenario: string, target: string, on: Record<string, () => void> = {}, ...rest: string[]) {
  const child = Bun.spawn(["sh", "-c", 'ulimit -n 8192 && exec "$0" "$@"', probe, scenario, target, ...rest], {
    stdout: "pipe",
    stderr: "inherit",
  });
  onCleanup(() => child.kill());
  const out: string[] = [];
  for await (const line of lines(child.stdout)) {
    console.log(line);
    out.push(line);
    on[line]?.();
  }
  expect(await child.exited, shown(out)).toBe(0);
  return out;
}

const found = (out: string[], start: string) => out.find((line) => line.startsWith(start));

const shown = (out: string[]) => `the probe said:\n${out.join("\n")}`;

test("250 calls and 1000 WebSockets are open at once, one of them flooding, and all end", async () => {
  const server = await site("live");

  const out = await drive("all", `127.0.0.1:${server.port}`, { release: server.release });

  expect(found(out, "opened"), shown(out)).toEndWith("open=1250");
  expect(found(out, "streams"), shown(out)).toBe("streams hellos=1000 echoes=1000 flood=true");
  expect(found(out, "calls"), shown(out)).toBe("calls answered=250 failed=0");
  expect(found(out, "done"), shown(out)).toBe("done ended=1000 open=0 waiting=0");
  expect(found(out, "fds"), shown(out)).toBe("fds leaked=0");
});

test("a site that stops reading loses the streams that hold most, and the rest end within the limit", async () => {
  const server = await site("deaf");

  const out = await drive("deaf", `127.0.0.1:${server.port}`);

  const held = /deaf shed=(\d+) ended=\d+ most_waiting=(\d+) open=(\d+)/;
  expect(found(out, "deaf"), shown(out)).toMatch(held);
  const [, shed, most, open] = held.exec(found(out, "deaf")!)!;
  expect(Number(shed), shown(out)).toBeGreaterThan(0);
  expect(Number(most), shown(out)).toBeLessThanOrEqual(8 * 1024 * 1024);
  expect(Number(shed) + Number(open), shown(out)).toBe(100);
  const ended = /ended_all ms=(\d+) open=0 waiting=0/;
  expect(found(out, "ended_all"), shown(out)).toMatch(ended);
  const [, milliseconds] = ended.exec(found(out, "ended_all")!)!;
  expect(Number(milliseconds), shown(out)).toBeLessThan(6_000);
  expect(found(out, "fds"), shown(out)).toBe("fds leaked=0");
});

test("a site that goes away ends every stream and every call once", async () => {
  const server = await site("live");

  const out = await drive("gone", `127.0.0.1:${server.port}`, { release: server.stop });

  expect(found(out, "opened"), shown(out)).toBe("opened open=1250");
  expect(found(out, "done"), shown(out)).toBe("done ended=1000 calls answered=0 failed=250 open=0");
  expect(found(out, "fds"), shown(out)).toBe("fds leaked=0");
});

test("a site that does not accept for a while when the calls open loses none of them", async () => {
  const server = await site("live");

  const out = await drive("gone", `127.0.0.1:${server.port}`, { "opening calls": server.stall, release: server.stop });

  expect(found(out, "opened"), shown(out)).toBe("opened open=1250");
  expect(found(out, "done"), shown(out)).toBe("done ended=1000 calls answered=0 failed=250 open=0");
});

test.each(["good", "self"] as const)("over https with the %s certificate a paused stream is not read and loses nothing", async (cert) => {
  const server = await tlsSite(cert, "burst");

  const out = await drive("https", `https://localhost:${server.port}`, {}, certFiles("ca").certFile);

  expect(found(out, "paused"), shown(out)).toBe("paused first=true added=0 busy=false");
  expect(found(out, "messages"), shown(out)).toBe("messages 20");
  expect(found(out, "done"), shown(out)).toBe("done ended=1 open=0");
  expect(found(out, "fds"), shown(out)).toBe("fds leaked=0");
});

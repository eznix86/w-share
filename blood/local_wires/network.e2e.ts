import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { certFiles, makeCertificates } from "../localtls/e2e/certificates.ts";
import { cleanUp, onCleanup, run, scratch } from "../localtls/e2e/sandbox.ts";
import { site as tlsSite } from "../local_wire/e2e/sites.ts";

setDefaultTimeout(120_000);

const WORKSPACE = join(import.meta.dir, "..");
const probe = join(scratch, "local-wires-probe");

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
  };
}

async function drive(scenario: string, target: string, onRelease: () => void = () => {}, ...rest: string[]) {
  const child = Bun.spawn(["sh", "-c", 'ulimit -n 8192 && exec "$0" "$@"', probe, scenario, target, ...rest], {
    stdout: "pipe",
    stderr: "inherit",
  });
  onCleanup(() => child.kill());
  const out: string[] = [];
  for await (const line of lines(child.stdout)) {
    console.log(line);
    out.push(line);
    if (line === "release") {
      onRelease();
    }
  }
  expect(await child.exited).toBe(0);
  return out;
}

const found = (out: string[], start: string) => out.find((line) => line.startsWith(start));

test("250 calls and 1000 WebSockets are open at once, one of them flooding, and all end", async () => {
  const server = await site("live");

  const out = await drive("all", `127.0.0.1:${server.port}`, server.release);

  expect(found(out, "opened")).toEndWith("open=1250");
  expect(found(out, "streams")).toBe("streams hellos=1000 echoes=1000 flood=true");
  expect(found(out, "calls")).toBe("calls answered=250 failed=0");
  expect(found(out, "done")).toBe("done ended=1000 open=0 waiting=0");
  expect(found(out, "fds")).toBe("fds leaked=0");
});

test("a site that stops reading loses the streams that hold most, and the rest end within the limit", async () => {
  const server = await site("deaf");

  const out = await drive("deaf", `127.0.0.1:${server.port}`);

  const [, shed, most, open] = /deaf shed=(\d+) ended=\d+ most_waiting=(\d+) open=(\d+)/.exec(found(out, "deaf")!)!;
  expect(Number(shed)).toBeGreaterThan(0);
  expect(Number(most)).toBeLessThanOrEqual(8 * 1024 * 1024);
  expect(Number(shed) + Number(open)).toBe(100);
  const [, milliseconds] = /ended_all ms=(\d+) open=0 waiting=0/.exec(found(out, "ended_all")!)!;
  expect(Number(milliseconds)).toBeLessThan(6_000);
  expect(found(out, "fds")).toBe("fds leaked=0");
});

test("a site that goes away ends every stream and every call once", async () => {
  const server = await site("live");

  const out = await drive("gone", `127.0.0.1:${server.port}`, server.stop);

  expect(found(out, "opened")).toBe("opened open=1250");
  expect(found(out, "done")).toBe("done ended=1000 calls answered=0 failed=250 open=0");
  expect(found(out, "fds")).toBe("fds leaked=0");
});

test.each(["good", "self"] as const)("over https with the %s certificate a paused stream is not read and loses nothing", async (cert) => {
  const server = await tlsSite(cert, "burst");

  const out = await drive("https", `https://localhost:${server.port}`, () => {}, certFiles("ca").certFile);

  expect(found(out, "paused")).toBe("paused first=true added=0 busy=false");
  expect(found(out, "messages")).toBe("messages 20");
  expect(found(out, "done")).toBe("done ended=1 open=0");
  expect(found(out, "fds")).toBe("fds leaked=0");
});

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { open, type Question } from "./session.ts";

const WORKSPACE = join(import.meta.dir, "..", "..");
const SECRET = "marker-7c1f";
const probe = { program: "", home: "" };

beforeAll(async () => {
  probe.home = await mkdtemp(join(tmpdir(), "prompts-probe-"));
  probe.program = join(probe.home, "probe");
  const workspace = await Bun.file(join(WORKSPACE, "workspace.blood")).text();
  const version = /toolchain: "([^"]+)"/.exec(workspace)![1];
  const blood = Bun.which("mise") ? ["mise", "x", `github:anomalyco/blood@${version}`, "--", "blood"] : ["blood"];
  const build = Bun.spawn(
    [...blood, "build", "prompts/probe", "-o", probe.program],
    { cwd: WORKSPACE, stdout: "inherit", stderr: "inherit" },
  );
  expect(await build.exited).toBe(0);
}, 600_000);

afterAll(() => rm(probe.home, { recursive: true }));

describe("the secret prompt in a terminal", () => {
  test("never shows the secret and puts the mode back", async () => {
    const session = open(probe, "secret");
    await session.until(/Token: /);

    session.type(`${SECRET}\r`);

    const [before, after] = await session.modes();
    expect(session.shown()).toContain(`secret given ${SECRET.length} bytes`);
    expect(session.shown()).not.toContain(SECRET);
    expect(after).toBe(before);
  });

  test("puts the mode back after Ctrl-C", async () => {
    const session = open(probe, "secret");
    await session.until(/Token: /);

    session.type("half\u0003");

    const [before, after] = await session.modes();
    expect(session.shown()).toContain("secret cancelled");
    expect(after).toBe(before);
  });

  for (const signal of ["SIGTERM", "SIGHUP", "SIGINT", "SIGQUIT"] as const) {
    test(`puts the mode back when ${signal} ends the program`, async () => {
      const session = open(probe, "secret");
      const pid = Number((await session.until(/pid (\d+)/))[1]);
      await session.until(/Token: /);

      process.kill(pid, signal);

      const [before, after] = await session.modes();
      expect(session.shown()).toMatch(/exit 1[2-9]\d/);
      expect(after).toBe(before);
    });
  }
});

describe("the text prompt in a terminal", () => {
  test("gives the typed line", async () => {
    const session = open(probe, "text");
    await session.until(/Server \(https:\/\/share\.domain\.tld\): /);

    session.type("https://a.example\r");

    await session.modes();
    expect(session.shown()).toContain("text given https://a.example");
  });

  for (const [key, name] of [["\u0003", "Ctrl-C"], ["\u0004", "Ctrl-D"]] as const) {
    test(`is cancelled by ${name}`, async () => {
      const session = open(probe, "text");
      await session.until(/Server \(/);
      await Bun.sleep(100);

      session.type(key);

      const [before, after] = await session.modes();
      expect(session.shown()).toContain("text cancelled");
      expect(session.shown()).toContain("exit 0");
      expect(after).toBe(before);
    });
  }
});

describe("the setup of the client in a terminal", () => {
  async function atTheCheck(question: Question) {
    const session = open(probe, question);
    await session.until(/server URL \(/);
    session.type("https://share.example\r");
    await session.until(/Checking server reachability/);
    return session;
  }

  test("never shows a token that is pasted before its question", async () => {
    const session = await atTheCheck("setup");

    session.type(`${SECRET}\r`);
    await session.until(/Auth token: /);
    session.type(`${SECRET}\r`);

    const [before, after] = await session.modes();
    expect(session.shown()).toContain("Saved config to");
    expect(session.shown()).not.toContain(SECRET);
    expect(after).toBe(before);
  }, 30_000);

  test("drops what was typed early when the server is not reached", async () => {
    const session = await atTheCheck("setup-refused");

    session.type(`${SECRET}\r`);

    const [before, after] = await session.modes();
    expect(session.shown()).toContain("Server is not reachable");
    expect(session.shown()).toContain("left[]");
    expect(session.shown()).not.toContain(SECRET);
    expect(after).toBe(before);
  }, 30_000);

  for (const [key, name] of [["\u0003", "Ctrl-C"], ["\u001c", "Ctrl-\\"]] as const) {
    test(`shows typing again after ${name} during the check`, async () => {
      const session = await atTheCheck("setup");
      await Bun.sleep(300);

      session.type(key);

      const [before, after] = await session.modes();
      expect(session.shown()).toMatch(/exit 1[2-9]\d/);
      expect(after).toBe(before);
    }, 30_000);
  }

  for (const signal of ["SIGTERM", "SIGHUP"] as const) {
    test(`shows typing again when ${signal} comes during the check`, async () => {
      const session = await atTheCheck("setup");
      const pid = Number(session.shown().match(/pid (\d+)/)![1]);
      await Bun.sleep(300);

      process.kill(pid, signal);

      const [before, after] = await session.modes();
      expect(session.shown()).toMatch(/exit 1[2-9]\d/);
      expect(after).toBe(before);
    }, 30_000);
  }

  test("reads from /dev/tty", async () => {
    const session = open(probe, "setup", "</dev/tty");
    await session.until(/server URL \(/);
    session.type("https://share.example\r");
    await session.until(/Auth token: /);
    session.type(`${SECRET}\r`);

    await session.modes();
    expect(session.shown()).toContain("Saved config to");
  }, 30_000);

  const ctrlCOnDevTty = process.platform === "darwin" ? /exit 130/ : /Cancelled\r\nexit 0/;

  for (const [key, name, shown] of [["\u0003", "Ctrl-C", ctrlCOnDevTty], ["\u0004", "Ctrl-D", /Cancelled/]] as const) {
    test(`is left with ${name} when reading from /dev/tty`, async () => {
      const session = open(probe, "setup", "</dev/tty");
      await session.until(/server URL \(/);
      await Bun.sleep(100);

      session.type(key);

      const [before, after] = await session.modes();
      expect(session.shown()).toMatch(shown);
      expect(after).toBe(before);
    }, 30_000);
  }
});

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open, type Question } from "../prompts/e2e/session.ts";
import { startFakeServer, type FakeServer } from "./fake-server.ts";
import { judgesBunServer, REPO_ROOT, TEST_TIMEOUT_MS, TOKEN, withDeadline } from "./harness.ts";

const WORKSPACE = join(import.meta.dir, "..");
const MARKER = "marker-3e9d";
const SAVED = JSON.stringify({ server: "http://127.0.0.1:1", token: TOKEN });
const NOWHERE = "http://127.0.0.1:1";

const built = { program: "", root: "" };
const servers: FakeServer[] = [];

async function fake(): Promise<{ server: FakeServer; saved: string }> {
  const server = await startFakeServer();

  servers.push(server);

  return { server, saved: JSON.stringify({ server: server.url, token: TOKEN }) };
}

beforeAll(async () => {
  built.root = await mkdtemp(join(tmpdir(), "command-e2e-"));

  if (!judgesBunServer) {
    built.program = process.env.W_SHARE_E2E_SERVER!.split(" ")[0]!;
    return;
  }

  built.program = join(built.root, "w");
  const workspace = await Bun.file(join(WORKSPACE, "workspace.blood")).text();
  const version = /toolchain: "([^"]+)"/.exec(workspace)![1];
  const blood = Bun.which("mise") ? [Bun.which("mise")!, "x", `github:anomalyco/blood@${version}`, "--", "blood"] : ["blood"];
  const build = Bun.spawn([...blood, "build", "w.main", "-o", built.program], { cwd: WORKSPACE, stdout: "inherit", stderr: "inherit" });
  expect(await build.exited).toBe(0);
}, 600_000);

afterAll(() => {
  servers.forEach((server) => server.stop());
  return rm(built.root, { recursive: true });
});

async function home(settings?: string): Promise<string> {
  const folder = await mkdtemp(join(built.root, "home-"));

  if (settings !== undefined) {
    await mkdir(join(folder, ".config", "w-share"), { recursive: true });
    await writeFile(join(folder, ".config", "w-share", "config.json"), settings);
  }

  return folder;
}

function offline(folder: string): Record<string, string> {
  return {
    PATH: "/usr/bin:/bin",
    HOME: folder,
    XDG_CONFIG_HOME: folder,
    HTTP_PROXY: NOWHERE,
    HTTPS_PROXY: NOWHERE,
    http_proxy: NOWHERE,
    https_proxy: NOWHERE,
  };
}

async function ran(command: string[], folder: string) {
  const child = Bun.spawn(command, { env: offline(folder), stdin: "ignore", stdout: "pipe", stderr: "pipe" });

  try {
    const [out, err, code] = await withDeadline(
      Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]),
      command.join(" "),
    );
    return { out, err, code };
  } finally {
    child.kill("SIGKILL");
  }
}

async function interrupted(words: string[], folder: string, server: FakeServer) {
  const child = Bun.spawn([built.program, ...words], { env: offline(folder), stdin: "ignore", stdout: "pipe", stderr: "pipe" });

  try {
    const tunnel = await server.tunnels.take("the client to connect");
    const login = await tunnel.messages.take("the login");
    child.kill("SIGINT");
    const [out, err, code] = await withDeadline(
      Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]),
      words.join(" "),
    );
    return { login, out, err, code };
  } finally {
    child.kill("SIGKILL");
  }
}

const blood = async (words: string[], folder?: string) => ran([built.program, ...words], folder ?? (await home()));

const bun = async (words: string[], folder?: string) =>
  ran([process.execPath, "--no-install", join(REPO_ROOT, "index.ts"), ...words], folder ?? (await home()));

describe("the http command reads its words as the old program does", () => {
  for (const words of [["http", "--help"], ["share", "--help"], ["help", "http"], ["help", "share"]]) {
    test(`${words.join(" ")} shows the same help`, async () => {
      const [ours, theirs] = await Promise.all([blood(words), bun(words)]);

      expect(ours).toEqual(theirs);
      expect(ours.code).toBe(0);
    }, TEST_TIMEOUT_MS);
  }

  for (const words of [
    ["http"],
    ["http", "--auth", ":8000"],
    ["http", ":1", "--name"],
    ["share", ":1", "--server"],
    ["http", ":1", "--host-header"],
    ["http", "--name", "docs", ":1", "--name"],
  ]) {
    test(`${words.join(" ")} is refused with the same line`, async () => {
      const [ours, theirs] = await Promise.all([blood(words), bun(words)]);

      expect(ours).toEqual(theirs);
      expect(ours.code).toBe(1);
    }, TEST_TIMEOUT_MS);
  }

  for (const words of [
    ["http", "--auth", MARKER, ":1"],
    ["http", "--auth", "a:b", "--auth", `${MARKER}:`, ":1"],
    ["http", "--name", "ab", ":1"],
    ["http", "--name", "a_b", ":1"],
    ["http", "--name", "docs", "--name", "-ab-", ":1"],
    ["http", "--host-header", "a b", ":1"],
  ]) {
    test(`${words.join(" ")} is refused with the same text`, async () => {
      const [ours, theirs] = await Promise.all([blood(words, await home(SAVED)), bun(words, await home(SAVED))]);

      expect({ err: ours.err, code: ours.code }).toEqual({ err: theirs.err, code: theirs.code });
      expect(ours.code).toBe(1);
      expect(ours.err).not.toContain(MARKER);
    }, TEST_TIMEOUT_MS);
  }

  test("only the last of two values is checked, and the checked tunnel reaches the server", async () => {
    const words = ["http", "--name", "a b", "--auth", "bad", "--host-header", "a b", "--name", "docs", "--auth", `me:${MARKER}`, "--host-header", "preserve", ":1"];

    const { server, saved } = await fake();

    const result = await interrupted(words, await home(saved), server);

    expect(result.login).toMatchObject({ type: "register", subdomain: "docs" });
    expect(result.err).toBe("");
    expect(result.code).toBe(130);
    expect(result.out).not.toContain(MARKER);
  }, TEST_TIMEOUT_MS);

  test("a wrong word is refused before anything is greeted, asked or saved", async () => {
    const folder = await home();

    const result = await blood(["http", "--server", NOWHERE, "--name", "a b", ":1"], folder);

    expect(result).toEqual({ out: "", err: "--name must contain only lowercase letters, numbers, and hyphens\n", code: 1 });
    expect(existsSync(join(folder, ".config"))).toBe(false);
  }, TEST_TIMEOUT_MS);
});

describe("the http command without a terminal", () => {
  for (const [settings, words, message] of [
    [undefined, ["http", ":1"], "error: no server and no token are saved, run 'w-share config' in a terminal\n"],
    ['{"token":"t"}', ["http", ":1"], "error: no server is saved, give --server or run 'w-share config' in a terminal\n"],
    [SAVED, ["http", ":1", "--auth"], "error: --auth asks for the name and the password, run it in a terminal or give --auth name:password\n"],
  ] as const) {
    test(`says how to go on: ${message.trim()}`, async () => {
      const result = await blood([...words], await home(settings));

      expect(result.err).toBe(message);
      expect(result.code).toBe(1);
    }, TEST_TIMEOUT_MS);
  }

  test("keeps the server of --server and the saved token", async () => {
    const { server } = await fake();
    const folder = await home(SAVED);
    const file = join(folder, ".config", "w-share", "config.json");

    await interrupted(["http", ":1", "--server", server.url], folder, server);
    const kept = JSON.parse(await readFile(file, "utf8"));
    await interrupted(["http", ":1", "--server", ""], folder, server);

    expect(kept).toEqual({ server: server.url, token: TOKEN });
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(kept);
  }, TEST_TIMEOUT_MS);

  test("config says that it needs a terminal", async () => {
    const result = await blood(["config"]);

    expect(result.err).toBe("w-share config asks questions, run it in a terminal\n");
    expect(result.code).toBe(1);
  }, TEST_TIMEOUT_MS);
});

describe("the questions of the http command in a terminal", () => {
  async function terminal(words: string, settings?: string) {
    const folder = await home(settings);
    const program = join(folder, "w-offline");
    const exports = Object.entries(offline(folder)).map(([name, value]) => `export ${name}='${value}'`);
    await writeFile(program, ["#!/bin/sh", ...exports, `exec '${built.program}' ${words}`, ""].join("\n"));
    await chmod(program, 0o700);
    return { folder, session: open({ program, home: folder }, "text" satisfies Question) };
  }

  test("never shows the asked password", async () => {
    const { server, saved } = await fake();
    const { session } = await terminal("http :1 --auth", saved);

    await session.until(/Basic Auth username/);
    session.type("me\r");
    await session.until(/Basic Auth password: /);
    session.type(`${MARKER}\r`);
    const tunnel = await server.tunnels.take("the client to connect");
    await tunnel.messages.take("the login");
    session.type("\u0003");
    const [before, after] = await session.modes();

    expect(session.shown()).toContain("Disconnected");
    expect(session.shown()).toContain("exit 130");
    expect(session.shown()).not.toContain(MARKER);
    expect(after).toBe(before);
  }, TEST_TIMEOUT_MS);

  for (const words of ["config", "http :1"]) {
    test(`${words} stops at a server that cannot be reached, saves nothing and leaves the terminal as it was`, async () => {
      const { folder, session } = await terminal(words);

      await session.until(/Your w-share server URL/);
      session.type(`${NOWHERE}\r`);
      const [before, after] = await session.modes();

      expect(session.shown()).toContain("Server is not reachable: Unable to reach server");
      expect(session.shown()).toContain("exit 1");
      expect(after).toBe(before);
      expect(existsSync(join(folder, ".config"))).toBe(false);
    }, TEST_TIMEOUT_MS);
  }

  test("Ctrl-C at the name ends with exit code 1", async () => {
    const { session } = await terminal("http :1 --auth", SAVED);

    await session.until(/Basic Auth username/);
    session.type("\u0003");
    await session.until(/done\r?\n/);

    expect(session.shown()).toMatch(/exit 1\r?\n/);
    await session.modes();
  }, TEST_TIMEOUT_MS);
});

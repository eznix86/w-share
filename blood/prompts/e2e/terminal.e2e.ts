import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";

const WORKSPACE = join(import.meta.dir, "..", "..");
const SECRET = "marker-7c1f";
let probe = "";

beforeAll(async () => {
  probe = join(await mkdtemp(join(tmpdir(), "prompts-probe-")), "probe");
  const workspace = await Bun.file(join(WORKSPACE, "workspace.blood")).text();
  const version = /toolchain: "([^"]+)"/.exec(workspace)![1];
  const build = Bun.spawn(
    ["mise", "x", `github:anomalyco/blood@${version}`, "--", "blood", "build", "prompts/probe", "-o", probe],
    { cwd: WORKSPACE, stdout: "inherit", stderr: "inherit" },
  );
  expect(await build.exited).toBe(0);
}, 600_000);

afterAll(() => rm(dirname(probe), { recursive: true }));

type Session = {
  shown: () => string;
  type: (keys: string) => void;
  until: (pattern: RegExp) => Promise<RegExpMatchArray>;
  modes: () => Promise<[string, string]>;
};

const ON_A_CONTROLLING_TERMINAL = "import pty, sys; pty.spawn(sys.argv[1:])";

function open(question: "secret" | "text"): Session {
  let output = "";
  const script = 'trap : INT QUIT; echo "before $(stty -g)"; "$0" "$@"; echo "exit $?"; echo "after $(stty -g)"; echo done';
  const shell = Bun.spawn(["python3", "-I", "-c", ON_A_CONTROLLING_TERMINAL, "/bin/sh", "-c", script, probe, question], {
    stdin: "pipe",
    stdout: "pipe",
    env: { PATH: "/usr/bin:/bin" },
  });
  const reading = (async () => {
    const decoder = new TextDecoder();
    for await (const bytes of shell.stdout) output += decoder.decode(bytes, { stream: true });
  })();

  const until = async (pattern: RegExp) => {
    for (let waited = 0; waited < 500; waited += 1) {
      const found = output.match(pattern);
      if (found) return found;
      await Bun.sleep(20);
    }
    shell.kill("SIGKILL");
    throw new Error(`no ${pattern} in ${JSON.stringify(output)}`);
  };

  return {
    shown: () => output,
    type: (keys) => {
      shell.stdin.write(keys);
      shell.stdin.flush();
    },
    until,
    modes: async () => {
      await until(/done\r?\n/);
      shell.kill("SIGKILL");
      await reading;
      return [output.match(/before (\S+)/)![1]!, output.match(/after (\S+)/)![1]!];
    },
  };
}

describe("the secret prompt in a terminal", () => {
  test("never shows the secret and puts the mode back", async () => {
    const session = open("secret");
    await session.until(/Token: /);

    session.type(`${SECRET}\r`);

    const [before, after] = await session.modes();
    expect(session.shown()).toContain(`secret given ${SECRET.length} bytes`);
    expect(session.shown()).not.toContain(SECRET);
    expect(after).toBe(before);
  });

  test("puts the mode back after Ctrl-C", async () => {
    const session = open("secret");
    await session.until(/Token: /);

    session.type("half\u0003");

    const [before, after] = await session.modes();
    expect(session.shown()).toContain("secret cancelled");
    expect(after).toBe(before);
  });

  for (const signal of ["SIGTERM", "SIGHUP", "SIGINT", "SIGQUIT"] as const) {
    test(`puts the mode back when ${signal} ends the program`, async () => {
      const session = open("secret");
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
    const session = open("text");
    await session.until(/Server \(https:\/\/share\.domain\.tld\): /);

    session.type("https://a.example\r");

    await session.modes();
    expect(session.shown()).toContain("text given https://a.example");
  });

  for (const [key, name] of [["\u0003", "Ctrl-C"], ["\u0004", "Ctrl-D"]] as const) {
    test(`is cancelled by ${name}`, async () => {
      const session = open("text");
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

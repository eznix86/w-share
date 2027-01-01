export type Probe = { program: string; home: string };

export type Question = "secret" | "text" | "setup" | "setup-refused";

type Session = {
  shown: () => string;
  type: (keys: string) => void;
  until: (pattern: RegExp) => Promise<RegExpMatchArray>;
  modes: () => Promise<[string, string]>;
};

function onAControllingTerminal(command: string[]): string[] {
  if (Bun.which("python3")) return ["python3", "-I", "-c", "import pty, sys; pty.spawn(sys.argv[1:])", ...command];
  const quoted = command.map((word) => `'${word.replaceAll("'", `'\\''`)}'`).join(" ");
  return ["script", "-qfc", `exec ${quoted}`, "/dev/null"];
}

const MACOS_PENDING_INPUT = 0x20000000;

const settings = (modes: string) =>
  modes.replace(/lflag=([0-9a-f]+)/, (_, flags) => `lflag=${(parseInt(flags, 16) & ~MACOS_PENDING_INPUT).toString(16)}`);

export function open(probe: Probe, question: Question, input: "" | "</dev/tty" = ""): Session {
  let output = "";
  const script = 'trap : INT QUIT; echo "before $(stty -g)"; "$0" "$@" ' + input + '; echo "exit $?"; echo "after $(stty -g)"; stty -icanon min 0 time 3; echo "left[$(dd bs=256 count=1 2>/dev/null)]"; echo done';
  const shell = Bun.spawn(onAControllingTerminal(["/bin/sh", "-c", script, probe.program, question]), {
    stdin: "pipe",
    stdout: "pipe",
    env: { PATH: process.env.PATH!, HOME: probe.home, SHELL: "/bin/sh" },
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
      return [settings(output.match(/before (\S+)/)![1]!), settings(output.match(/after (\S+)/)![1]!)];
    },
  };
}

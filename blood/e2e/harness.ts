import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import path from "node:path";

export const TOKEN = "e2e-test-token-not-a-secret";
export const judgesBunServer = !process.env.W_SHARE_E2E_SERVER;
export const WAIT_MS = 20_000;
export const TEST_TIMEOUT_MS = 60_000;
export const REPO_ROOT = path.resolve(import.meta.dir, "../..");

const START_ATTEMPTS = 3;
const POLL_MS = 20;
const OUTPUT_TAIL_CHARS = 4_000;

export async function withDeadline<T>(promise: Promise<T>, what: string, ms = WAIT_MS): Promise<T> {
  let timer: Timer | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms waiting for ${what}`)), ms);
  });

  try {
    return await Promise.race([promise, expired]);
  } finally {
    clearTimeout(timer);
  }
}

export async function waitFor(condition: () => boolean | Promise<boolean>, what: string, ms = WAIT_MS): Promise<void> {
  const deadline = Date.now() + ms;

  while (!(await condition())) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out after ${ms}ms waiting for ${what}`);
    }

    await Bun.sleep(POLL_MS);
  }
}

export class Inbox<T> {
  private readonly items: T[] = [];
  private readonly wakers = new Set<() => void>();

  push(item: T): void {
    this.items.push(item);

    for (const wake of this.wakers) {
      wake();
    }
  }

  async take(what: string, matches: (item: T) => boolean = () => true, ms = WAIT_MS): Promise<T> {
    let wake = () => {};

    const found = new Promise<T>((resolve) => {
      wake = () => {
        const index = this.items.findIndex(matches);
        const [item] = index === -1 ? [] : this.items.splice(index, 1);

        if (item !== undefined) {
          this.wakers.delete(wake);
          resolve(item);
        }
      };
      this.wakers.add(wake);
      wake();
    });

    try {
      return await withDeadline(found, what, ms);
    } finally {
      this.wakers.delete(wake);
    }
  }

  pending(): readonly T[] {
    return this.items;
  }
}

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();

    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();

      probe.close(() => {
        if (address && typeof address === "object") {
          resolve(address.port);
        } else {
          reject(new Error("No port was assigned"));
        }
      });
    });
  });
}

const children = new Set<Bun.Subprocess>();

process.on("exit", () => {
  for (const child of children) {
    child.kill("SIGKILL");
  }
});

export type ChildProgram = {
  child: Bun.Subprocess<"pipe", "pipe", "pipe">;
  output: () => string;
  stdout: () => string;
  terminate: () => Promise<void>;
  stop: () => Promise<void>;
};

export function startProgram(command: string[], env: Record<string, string>): ChildProgram {
  const child = Bun.spawn(command, {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  let tail = "";
  let written = "";

  children.add(child);

  for (const stream of [child.stdout, child.stderr]) {
    void (async () => {
      const decoder = new TextDecoder();

      for await (const chunk of stream) {
        const text = decoder.decode(chunk, { stream: true });

        tail = (tail + text).slice(-OUTPUT_TAIL_CHARS);

        if (stream === child.stdout) {
          written += text;
        }
      }
    })();
  }

  return {
    child,
    output: () => tail,
    stdout: () => written,
    async terminate() {
      child.kill("SIGTERM");
      await withDeadline(child.exited, `process ${child.pid} to end after SIGTERM`);
      children.delete(child);
    },
    async stop() {
      child.kill("SIGKILL");
      await withDeadline(child.exited, `process ${child.pid} to exit`);
      children.delete(child);
    },
  };
}

export type ServerUnderTest = {
  port: number;
  domain: string;
  httpUrl: string;
  wsUrl: string;
  hostOf: (name: string) => string;
  stdout: () => string;
  terminate: () => Promise<void>;
  stop: () => Promise<void>;
};

export type ServerOptions = { args?: string[]; port?: number };

export async function spawnServer(options: ServerOptions = {}): Promise<ServerUnderTest> {
  const command = (process.env.W_SHARE_E2E_SERVER ?? "bun run index.ts serve").split(" ").filter(Boolean);
  let failure = "";

  const attempts = options.port === undefined ? START_ATTEMPTS : 1;

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const port = options.port ?? (await freePort());
    const domain = `e2e-${randomBytes(4).toString("hex")}.test`;
    const program = startProgram([...command, "--domain", domain, "--port", String(port), ...(options.args ?? [])], {
      W_SHARE_TOKEN: TOKEN,
    });

    try {
      await waitFor(
        async () => program.child.exitCode !== null || (await servesDomain(port, domain)),
        "the server to answer /health",
      );
    } catch (error) {
      await program.stop();
      throw new Error(`${String(error)}\n${program.output()}`);
    }

    if (program.child.exitCode === null) {
      return {
        port,
        domain,
        httpUrl: `http://127.0.0.1:${port}`,
        wsUrl: `ws://127.0.0.1:${port}`,
        hostOf: (name) => `${name}.${domain}`,
        stdout: program.stdout,
        terminate: () => program.terminate(),
        stop: () => program.stop(),
      };
    }

    failure = program.output();
    await program.stop();
  }

  throw new Error(`The server did not start:\n${failure}`);
}

async function servesDomain(port: number, domain: string): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { host: domain, connection: "close" },
      signal: AbortSignal.timeout(1_000),
    });

    return (await response.text()).includes(domain);
  } catch {
    return false;
  }
}

export function uniqueName(prefix: string): string {
  return `${prefix}-${randomBytes(4).toString("hex")}`;
}

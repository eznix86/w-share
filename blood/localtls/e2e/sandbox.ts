import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const scratch = mkdtempSync(join(tmpdir(), "localtls-"));

const withoutDefaultExtensions = join(scratch, "openssl.cnf");
writeFileSync(withoutDefaultExtensions, "[req]\ndistinguished_name = subject\n[subject]\n");

const stoppers: Array<() => unknown> = [];

export const onCleanup = (stop: () => unknown) => stoppers.push(stop);

export function cleanUp(): void {
  for (const stop of stoppers) {
    stop();
  }
  rmSync(scratch, { recursive: true, force: true });
}

export async function run(command: string[], cwd = scratch): Promise<string> {
  const child = Bun.spawn(command, {
    cwd,
    env: { ...process.env, OPENSSL_CONF: withoutDefaultExtensions },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) {
    throw new Error(`${command[0]} exited ${code}\n${out}\n${err}`);
  }
  return out;
}

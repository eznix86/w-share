import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startProgram, TOKEN, waitFor, type ChildProgram } from "./harness.ts";

const NOWHERE = "http://127.0.0.1:1";
const LOCAL = "127.0.0.1,localhost,::1";

export type Client = ChildProgram & {
  exit: () => Promise<number>;
};

export const programs = new Set<ChildProgram>();

export function clientEnvironment(server: string, token = TOKEN): Record<string, string> {
  const home = mkdtempSync(join(tmpdir(), "w-client-"));
  const folder = join(home, ".config", "w-share");

  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "config.json"), JSON.stringify({ server, token }), { mode: 0o600 });

  return {
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    HTTP_PROXY: NOWHERE,
    HTTPS_PROXY: NOWHERE,
    http_proxy: NOWHERE,
    https_proxy: NOWHERE,
    NO_PROXY: LOCAL,
    no_proxy: LOCAL,
    NO_COLOR: "1",
  };
}

export function clientCommand(binary: string): string[] {
  return (process.env.W_SHARE_E2E_CLIENT ?? binary).split(" ");
}

export function startClient(binary: string, server: string, args: string[], token?: string): Client {
  const program = startProgram([...clientCommand(binary), "http", ...args], clientEnvironment(server, token));

  programs.add(program);

  return { ...program, exit: () => program.child.exited };
}

export async function assigned(client: ChildProgram): Promise<string> {
  const pattern = /Assigned URL\s+https?:\/\/([a-z0-9_-]+)\./;

  try {
    await waitFor(() => pattern.test(client.stdout()), "the client to show its address");
  } catch (error) {
    throw new Error(`${String(error)}\n${client.output()}`);
  }

  return pattern.exec(client.stdout())![1]!;
}

export async function stopPrograms(): Promise<void> {
  for (const program of programs) {
    await program.stop();
  }

  programs.clear();
}

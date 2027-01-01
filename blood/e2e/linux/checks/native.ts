import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { freePort, startProgram, TOKEN, waitFor, type ChildProgram, type ServerUnderTest } from "../../harness.ts";
import { exchange, requestText } from "../../raw-http.ts";

const TICKS_PER_SECOND = 100;
const SETTLE_MS = 500;

export type NativeServer = ServerUnderTest & {
  pid: number;
  program: ChildProgram;
};

export async function startNative(): Promise<NativeServer> {
  const command = (process.env.W_SHARE_E2E_SERVER ?? "bun run index.ts serve").split(" ").filter(Boolean);
  const port = await freePort();
  const domain = `e2e-${randomBytes(4).toString("hex")}.test`;
  const program = startProgram([...command, "--domain", domain, "--port", String(port)], { W_SHARE_TOKEN: TOKEN });
  const server: NativeServer = {
    port,
    domain,
    httpUrl: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}`,
    hostOf: (name) => `${name}.${domain}`,
    stdout: program.stdout,
    terminate: () => program.terminate(),
    stop: () => program.stop(),
    pid: program.child.pid,
    program,
  };

  await waitFor(() => isHealthy(server).catch(() => false), `the server to answer /health\n${program.output()}`);

  return server;
}

export async function isHealthy(server: ServerUnderTest): Promise<boolean> {
  const response = await exchange(server.port, requestText({ path: "/health", host: server.domain, headers: ["Connection: close"] }));

  return response.status === 200;
}

export async function settledDescriptors(server: NativeServer): Promise<number> {
  await Bun.sleep(SETTLE_MS);

  return openDescriptors(server);
}

export function openDescriptors(server: NativeServer): number {
  return readdirSync(`/proc/${server.pid}/fd`).length;
}

export function cpuSeconds(server: NativeServer): number {
  const stat = readFileSync(`/proc/${server.pid}/stat`, "latin1");
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");

  return (Number(fields[11]) + Number(fields[12])) / TICKS_PER_SECOND;
}

export function residentKiB(server: NativeServer): number {
  const resident = /^VmRSS:\s+(\d+) kB$/m.exec(readFileSync(`/proc/${server.pid}/status`, "latin1"));

  if (!resident) {
    throw new Error(`No VmRSS for process ${server.pid}`);
  }

  return Number(resident[1]);
}

export async function inBatches<T>(total: number, size: number, one: (index: number) => Promise<T>): Promise<T[]> {
  const results: T[] = [];

  for (let start = 0; start < total; start += size) {
    results.push(...(await Promise.all(Array.from({ length: Math.min(size, total - start) }, (_, offset) => one(start + offset)))));
  }

  return results;
}

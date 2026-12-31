import { join } from "node:path";
import { certFiles } from "./certificates.ts";
import { run, scratch } from "./sandbox.ts";

export const NAME = "my-app.test";

const WORKSPACE = join(import.meta.dir, "..", "..");
const probe = join(scratch, "probe");

export async function buildProbe(): Promise<void> {
  const workspace = await Bun.file(join(WORKSPACE, "workspace.blood")).text();
  const version = /toolchain: "([^"]+)"/.exec(workspace)![1];
  const blood = ["mise", "x", `github:anomalyco/blood@${version}`, "--", "blood"];
  await run([...blood, "build", "localtls/probe", "--release", "-o", probe], WORKSPACE);
}

export const local = (mode: string, port: number, ...rest: string[]) => run([probe, mode, NAME, String(port), ...rest]);

export const verified = (port: number) => run([probe, "verified", "localhost", String(port), certFiles("ca").certFile]);

export async function residentKilobytes(mode: string, port: number, count: number): Promise<{ samples: number[]; last: string; code: number }> {
  const child = Bun.spawn([probe, mode, NAME, String(port), String(count)], { stdout: "pipe", stderr: "inherit" });
  const samples: number[] = [];
  let last = "";
  for await (const chunk of child.stdout) {
    last = new TextDecoder().decode(chunk).trim().split("\n").at(-1)!;
    samples.push(Number((await run(["ps", "-o", "rss=", "-p", String(child.pid)])).trim()));
  }
  return { samples, last, code: await child.exited };
}

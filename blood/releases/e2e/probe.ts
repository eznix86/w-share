import { join } from "node:path";
import { run, scratch } from "../../localtls/e2e/sandbox.ts";
import { certFile } from "./certificates.ts";

const WORKSPACE = join(import.meta.dir, "..", "..");
const probe = join(scratch, "releases-probe");

export async function buildProbe(): Promise<void> {
  const workspace = await Bun.file(join(WORKSPACE, "workspace.blood")).text();
  const version = /toolchain: "([^"]+)"/.exec(workspace)![1];
  await run(["mise", "x", `github:anomalyco/blood@${version}`, "--", "blood", "build", "releases/probe", "--release", "-o", probe], WORKSPACE);
}

export type Question = "latest" | "installer";

export const trustTestAuthority = () => ["--cacert", certFile("ca")];

export const reach = (from: string, port: number) => ["--connect-to", `${from}:127.0.0.1:${port}`];

export const fakeGitHubAt = (port: number) => [...reach("github.com:443", port), ...reach("raw.githubusercontent.com:443", port), "--noproxy", "*"];

export type Wiring = { curl?: string[]; limitMs?: number; environment?: string[] };

export function ask(what: Question, wiring: Wiring): Promise<string> {
  const { curl = [], limitMs = 10_000, environment = [] } = wiring;
  return run(["env", ...environment, probe, what, String(limitMs), ...curl]);
}

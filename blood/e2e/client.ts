import path from "node:path";
import { startProgram, TOKEN, uniqueName, waitFor, type ServerUnderTest } from "./harness.ts";

export type RunningClient = {
  name: string;
  host: string;
  stop: () => Promise<void>;
};

export async function spawnClient(
  server: ServerUnderTest,
  options: { target: string; basicAuth?: { username: string; password: string } },
): Promise<RunningClient> {
  const name = uniqueName("real");
  const program = startProgram(["bun", "run", path.join(import.meta.dir, "client-process.ts")], {
    E2E_SERVER_URL: server.httpUrl,
    E2E_TOKEN: TOKEN,
    E2E_TARGET: options.target,
    E2E_NAME: name,
    E2E_BASIC_AUTH: options.basicAuth ? JSON.stringify(options.basicAuth) : "",
  });

  try {
    await waitFor(() => program.output().includes(`${name}.${server.domain}`), "the real client to register");
  } catch (error) {
    await program.stop();
    throw new Error(`${String(error)}\n${program.output()}`);
  }

  return { name, host: server.hostOf(name), stop: () => program.stop() };
}

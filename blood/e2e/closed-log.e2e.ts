import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freePort, judgesBunServer, startProgram, TEST_TIMEOUT_MS, TOKEN, waitFor, withDeadline, type ServerUnderTest } from "./harness.ts";
import { FakeTunnel } from "./tunnel.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

const DOMAIN = "closed-log.test";
const READ_ONE_LINE_THEN_CLOSE = 'mkfifo "$0" && { head -n 1 <"$0" >/dev/null & exec "$@" >"$0" 2>&1; }';

test.skipIf(judgesBunServer)("the server goes on serving after the reader of its log and errors went away, and stops cleanly", async () => {
  const command = process.env.W_SHARE_E2E_SERVER!.split(" ").filter(Boolean);
  const port = await freePort();
  const folder = await mkdtemp(join(tmpdir(), "w-closed-log-"));
  const server = startProgram(
    ["bash", "-c", READ_ONE_LINE_THEN_CLOSE, join(folder, "log"), ...command, "--domain", DOMAIN, "--port", String(port)],
    { W_SHARE_TOKEN: TOKEN },
  );
  const health = async () => {
    const response = await fetch(`http://127.0.0.1:${port}/health`, { headers: { host: DOMAIN, connection: "close" } });

    return response.status;
  };

  try {
    await waitFor(() => health().then((status) => status === 200, () => false), "the server to answer /health");
    const under = { port, domain: DOMAIN, wsUrl: `ws://127.0.0.1:${port}`, hostOf: (name: string) => `${name}.${DOMAIN}` };

    for (const name of ["first", "second", "third"]) {
      const { tunnel } = await FakeTunnel.register(under as ServerUnderTest, { name });

      tunnel.close();
      await Bun.sleep(200);
    }

    expect(await health()).toBe(200);
    expect(server.child.exitCode).toBeNull();

    server.child.kill("SIGTERM");

    expect(await withDeadline(server.child.exited, "the server to stop")).toBe(0);
  } finally {
    await server.stop();
    await rm(folder, { recursive: true });
  }
});

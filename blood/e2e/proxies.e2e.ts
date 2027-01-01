import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { judgesBunServer, spawnServer, TEST_TIMEOUT_MS, type ServerUnderTest } from "./harness.ts";
import { requestUpgrade } from "./raw-websocket.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

const UPGRADES_PER_MINUTE = 20;

let server: ServerUnderTest;

afterEach(async () => {
  await server?.stop();
});

async function strangerStatuses(): Promise<number[]> {
  const statuses: number[] = [];

  for (let index = 1; index <= UPGRADES_PER_MINUTE + 1; index += 1) {
    const { connection, response } = await requestUpgrade(server.port, {
      host: server.domain,
      path: "/ws",
      headers: [`X-Forwarded-For: 203.0.113.${index}`],
    });
    connection.destroy();
    statuses.push(response.status);
  }

  return statuses;
}

describe.skipIf(judgesBunServer)("a stranger that looks like a proxy, as behind a published Docker port", () => {
  test("gets a new limit for each address it claims by default", async () => {
    server = await spawnServer();

    const statuses = await strangerStatuses();

    expect(statuses).toEqual(Array(UPGRADES_PER_MINUTE + 1).fill(101));
  });

  for (const list of ["none", "203.0.113.0/24"]) {
    test(`is counted by its own address with --trusted-proxy ${list}`, async () => {
      server = await spawnServer({ args: ["--trusted-proxy", list] });

      const statuses = await strangerStatuses();

      expect(statuses).toEqual([...Array(UPGRADES_PER_MINUTE).fill(101), 429]);
      expect(server.stdout()).toContain('"client_ip":"127.0.0.1"');
    });
  }
});

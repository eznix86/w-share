import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { judgesBunServer, spawnServer, TEST_TIMEOUT_MS, TOKEN, type ServerUnderTest } from "./harness.ts";
import { requestUpgrade } from "./raw-websocket.ts";
import { FakeTunnel } from "./tunnel.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

const UPGRADES_PER_MINUTE = 20;
const FAILED_LOGINS_ALLOWED = 10;

let server: ServerUnderTest;

beforeEach(async () => {
  server = await spawnServer();
});

afterEach(async () => {
  await server?.stop();
});

async function upgradeStatus(headers: string[] = []): Promise<number> {
  const { connection, response } = await requestUpgrade(server.port, { host: server.domain, path: "/ws", headers });
  connection.destroy();

  return response.status;
}

async function upgradeStatuses(count: number, headersFor: (index: number) => string[] = () => []): Promise<number[]> {
  const statuses: number[] = [];

  for (let index = 0; index < count; index += 1) {
    statuses.push(await upgradeStatus(headersFor(index)));
  }

  return statuses;
}

async function login(token: string): Promise<string> {
  const tunnel = await FakeTunnel.open(server, { address: "loopback" });
  tunnel.send({ type: "auth-check", token });
  const reply = await tunnel.next();
  await tunnel.closed;

  return reply.type === "error" ? String(reply.code) : reply.type;
}

async function failLogins(count: number): Promise<string[]> {
  const replies: string[] = [];

  for (let index = 0; index < count; index += 1) {
    replies.push(await login("wrong-token"));
  }

  return replies;
}

describe("tunnel upgrades from one address", () => {
  test("the 21st in a minute gets 429", async () => {
    const accepted = await upgradeStatuses(UPGRADES_PER_MINUTE);

    const refused = await upgradeStatus();

    expect(accepted).toEqual(Array(UPGRADES_PER_MINUTE).fill(101));
    expect(refused).toBe(429);
  });

  test("another address still gets through", async () => {
    await upgradeStatuses(UPGRADES_PER_MINUTE);

    const status = await upgradeStatus(["X-Forwarded-For: 198.51.100.77"]);

    expect(status).toBe(101);
  });

  test.skipIf(judgesBunServer)("the address is the rightmost one in X-Forwarded-For", async () => {
    await upgradeStatuses(UPGRADES_PER_MINUTE, (index) => [`X-Forwarded-For: 203.0.113.${index}, 198.51.100.88`]);

    const status = await upgradeStatus(["X-Forwarded-For: 203.0.113.250, 198.51.100.88"]);

    expect(status).toBe(429);
  });

  test.skipIf(judgesBunServer).each(["X-Real-IP", "CF-Connecting-IP", "True-Client-IP"])(
    "a new %s on each try does not avoid the limit",
    async (header) => {
      await upgradeStatuses(UPGRADES_PER_MINUTE, (index) => [`${header}: 203.0.113.${index}`]);

      const status = await upgradeStatus([`${header}: 203.0.113.250`]);

      expect(status).toBe(429);
    },
  );
});

describe("failed logins from one address", () => {
  test("the 11th is answered with RATE_LIMITED", async () => {
    const allowed = await failLogins(FAILED_LOGINS_ALLOWED);

    const refused = await login("wrong-token");

    expect(allowed).toEqual(Array(FAILED_LOGINS_ALLOWED).fill("AUTH_FAILED"));
    expect(refused).toBe("RATE_LIMITED");
  });

  test("once limited, the right token is refused too", async () => {
    await failLogins(FAILED_LOGINS_ALLOWED);

    const reply = await login(TOKEN);

    expect(reply).toBe("RATE_LIMITED");
  });

  test("a successful login clears the count", async () => {
    await failLogins(FAILED_LOGINS_ALLOWED - 1);
    await login(TOKEN);

    const replies = await failLogins(2);

    expect(replies).toEqual(["AUTH_FAILED", "AUTH_FAILED"]);
  });
});

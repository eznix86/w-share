import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Browser } from "./browser.ts";
import { judgesBunServer, spawnServer, TEST_TIMEOUT_MS, TOKEN, uniqueName, waitFor, type ServerUnderTest } from "./harness.ts";
import { RawConnection, requestText } from "./raw-http.ts";
import { requestUpgrade } from "./raw-websocket.ts";
import { FakeTunnel } from "./tunnel.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

const UPGRADES_PER_MINUTE = 20;
const FAILED_LOGINS_ALLOWED = 10;
const FAMILIES = [
  { family: "IPv4", address: "127.0.0.1", authority: "127.0.0.1", client: (host: number) => `203.0.113.${host}` },
  { family: "IPv6", address: "::1", authority: "[::1]", client: (host: number) => `2001:db8:0:1::${host.toString(16)}` },
] as const;

type Family = (typeof FAMILIES)[number];

let server: ServerUnderTest;

beforeEach(async () => {
  server = await spawnServer();
});

afterEach(async () => {
  await server?.stop();
});

function over({ authority }: Family): ServerUnderTest {
  return { ...server, wsUrl: `ws://${authority}:${server.port}` };
}

async function upgradeStatus(family: Family, forwardedFor?: string): Promise<number> {
  const { connection, response } = await requestUpgrade(server.port, {
    address: family.address,
    host: server.domain,
    path: "/ws",
    headers: forwardedFor === undefined ? [] : [`X-Forwarded-For: ${forwardedFor}`],
  });
  connection.destroy();

  return response.status;
}

async function upgradeStatuses(family: Family, forwardedFor: (index: number) => string | undefined): Promise<number[]> {
  const statuses: number[] = [];

  for (let index = 1; index <= UPGRADES_PER_MINUTE; index += 1) {
    statuses.push(await upgradeStatus(family, forwardedFor(index)));
  }

  return statuses;
}

async function login(family: Family, forwardedFor: string, token: string): Promise<string> {
  const tunnel = await FakeTunnel.open(over(family), { address: { ip: forwardedFor } });
  tunnel.send({ type: "auth-check", token });
  const reply = await tunnel.next();
  await tunnel.closed;

  return reply.type === "error" ? String(reply.code) : reply.type;
}

async function visit(family: Family, host: string, headers: string[]): Promise<number> {
  const connection = await RawConnection.open(server.port, family.address);
  connection.write(requestText({ host, headers }));
  const response = await connection.readResponse();
  connection.destroy();

  return response.status;
}

describe("both families on one port", () => {
  test("a tunnel, a request and a WebSocket work over each family in the same run", async () => {
    for (const tunnelSide of FAMILIES) {
      for (const visitorSide of FAMILIES) {
        const name = uniqueName("family");
        const host = server.hostOf(name);
        const tunnel = await FakeTunnel.open(over(tunnelSide));
        tunnel.send({ type: "register", token: TOKEN, subdomain: name });
        await tunnel.expect("registered");

        const connection = await RawConnection.open(server.port, visitorSide.address);
        connection.write(requestText({ host, path: `/from-${visitorSide.family}` }));
        tunnel.respond(await tunnel.nextRequest(`/from-${visitorSide.family}`), { body: "through" });
        const response = await connection.readResponse();
        connection.destroy();

        const browser = await Browser.open(over(visitorSide), { host, path: "/live" });
        const opened = await tunnel.nextProxyOpen();
        tunnel.send({ type: "ws-proxy-data", id: opened.id, isBinary: false, dataBase64: Buffer.from("hello").toString("base64") });

        expect(response.body.toString()).toBe("through");
        expect(await browser.next()).toEqual({ kind: "text", text: "hello" });
        browser.socket.close();
        await tunnel.close();
      }
    }
  });

  test.skipIf(judgesBunServer)("the log has the plain address of each family", async () => {
    for (const family of FAMILIES) {
      await upgradeStatus(family);
    }

    for (const { address } of FAMILIES) {
      await waitFor(() => server.stdout().includes(`"client_ip":"${address}"`), `the log line of ${address}`);
    }
    expect(server.stdout()).not.toContain("::ffff:");
  });

  test.skipIf(judgesBunServer)("the upgrades of one family do not use up the other", async () => {
    const [ipv4, ipv6] = FAMILIES;
    await upgradeStatuses(ipv4, () => undefined);

    const same = await upgradeStatus(ipv4);
    const other = await upgradeStatus(ipv6);

    expect([same, other]).toEqual([429, 101]);
  });
});

describe.skipIf(judgesBunServer)("limits over ::1 and over 127.0.0.1", () => {
  const [ipv4, ipv6] = FAMILIES;

  test("upgrades count per IPv6 /64 and per IPv4 address", async () => {
    const network = await upgradeStatuses(ipv6, ipv6.client);
    const addresses = await upgradeStatuses(ipv4, ipv4.client);

    const sameNetwork = await upgradeStatus(ipv6, ipv6.client(200));
    const nextNetwork = await upgradeStatus(ipv6, "2001:db8:0:2::1");
    const nextAddress = await upgradeStatus(ipv4, ipv4.client(200));

    expect([...network, ...addresses]).toEqual(Array(2 * UPGRADES_PER_MINUTE).fill(101));
    expect([sameNetwork, nextNetwork, nextAddress]).toEqual([429, 101, 101]);
    await waitFor(() => server.stdout().includes(`"client_ip":"${ipv6.client(200)}"`), "the log line of the /64 address");
  });

  for (const family of FAMILIES) {
    test(`the 11th failed login is refused over ${family.family}`, async () => {
      const replies: string[] = [];
      for (let index = 1; index <= FAILED_LOGINS_ALLOWED; index += 1) {
        replies.push(await login(family, family === ipv6 ? family.client(index) : family.client(1), "wrong-token"));
      }

      const refused = await login(family, family === ipv6 ? family.client(200) : family.client(1), TOKEN);

      expect(replies).toEqual(Array(FAILED_LOGINS_ALLOWED).fill("AUTH_FAILED"));
      expect(refused).toBe("RATE_LIMITED");
    });

    test(`the 11th wrong password has to wait over ${family.family}`, async () => {
      const name = uniqueName("locked");
      const tunnel = await FakeTunnel.open(server);
      tunnel.send({ type: "register", token: TOKEN, subdomain: name, basicAuth: { username: "ada", password: "s3cret" } });
      await tunnel.expect("registered");
      const guess = (index: number) =>
        visit(family, server.hostOf(name), [
          `X-Forwarded-For: ${family === ipv6 ? family.client(index) : family.client(1)}`,
          `Authorization: Basic ${Buffer.from("ada:wrong").toString("base64")}`,
        ]);
      const statuses: number[] = [];

      for (let index = 1; index <= FAILED_LOGINS_ALLOWED + 1; index += 1) {
        statuses.push(await guess(index));
      }

      expect(statuses).toEqual([...Array(FAILED_LOGINS_ALLOWED).fill(401), 429]);
      await tunnel.close();
    });
  }
});

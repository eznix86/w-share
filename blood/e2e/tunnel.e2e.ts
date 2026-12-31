import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { registeredMessageSchema } from "../../src/shared/types.ts";
import { judgesBunServer, spawnServer, TEST_TIMEOUT_MS, TOKEN, uniqueName, waitFor, type ServerUnderTest } from "./harness.ts";
import { exchange, RawConnection, requestText } from "./raw-http.ts";
import { requestUpgrade } from "./raw-websocket.ts";
import { distinctClientAddress, FakeTunnel } from "./tunnel.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

let server: ServerUnderTest;

beforeAll(async () => {
  server = await spawnServer();
});

afterAll(async () => {
  await server?.stop();
});

async function visit(host: string): Promise<number> {
  return (await exchange(server.port, requestText({ host }))).status;
}

async function visitThrough(tunnel: FakeTunnel, host: string, path: string): Promise<string> {
  const connection = await RawConnection.open(server.port);
  connection.write(requestText({ host, path }));
  tunnel.respond(await tunnel.nextRequest(path), { body: `served ${path}` });
  const response = await connection.readResponse();
  connection.destroy();

  return response.body.toString();
}

describe("authentication", () => {
  test.each(["register", "auth-check"])("a %s with a wrong token is refused and the socket closed", async (type) => {
    const tunnel = await FakeTunnel.open(server);

    tunnel.send({ type, token: "wrong-token" });

    expect(await tunnel.expect("error")).toMatchObject({ code: "AUTH_FAILED" });
    await tunnel.closed;
  });

  test("an auth-check with the right token is confirmed and the socket closed", async () => {
    const tunnel = await FakeTunnel.open(server);

    tunnel.send({ type: "auth-check", token: TOKEN });

    expect(await tunnel.next()).toEqual({ type: "auth-ok" });
    await tunnel.closed;
  });
});

describe("registration", () => {
  test("a requested name comes back with its public URL", async () => {
    const tunnel = await FakeTunnel.open(server);
    const name = uniqueName("named");

    tunnel.send({ type: "register", token: TOKEN, subdomain: name });
    const registered = registeredMessageSchema.parse(await tunnel.expect("registered"));

    expect(registered).toEqual({ type: "registered", subdomain: name, url: `https://${server.hostOf(name)}` });
    await tunnel.close();
  });

  test("a requested name is lowercased", async () => {
    const tunnel = await FakeTunnel.open(server);
    const name = uniqueName("Mixed-Case");

    tunnel.send({ type: "register", token: TOKEN, subdomain: name });

    expect(await tunnel.expect("registered")).toMatchObject({ subdomain: name.toLowerCase() });
    await tunnel.close();
  });

  test("without a name the server picks one that routes to the tunnel", async () => {
    const tunnel = await FakeTunnel.open(server);

    tunnel.send({ type: "register", token: TOKEN });
    const registered = registeredMessageSchema.parse(await tunnel.expect("registered"));

    expect(await visitThrough(tunnel, server.hostOf(registered.subdomain), "/picked")).toBe("served /picked");
    await tunnel.close();
  });

  test("a second registration on one socket is refused and the first keeps working", async () => {
    const { tunnel, host } = await FakeTunnel.register(server);

    tunnel.send({ type: "register", token: TOKEN, subdomain: uniqueName("second") });

    expect(await tunnel.expect("error")).toMatchObject({ code: "ALREADY_REGISTERED" });
    expect(await visitThrough(tunnel, host, "/still-first")).toBe("served /still-first");
    await tunnel.close();
  });

  test("a name in use is refused and stays with its owner", async () => {
    const owner = await FakeTunnel.register(server);
    const late = await FakeTunnel.open(server);

    late.send({ type: "register", token: TOKEN, subdomain: owner.name });

    expect(await late.expect("error")).toMatchObject({ code: "REGISTER_FAILED" });
    expect(await visitThrough(owner.tunnel, owner.host, "/owned")).toBe("served /owned");
    await late.close();
    await owner.tunnel.close();
  });

  test.each(["ab", "a".repeat(64), "-leading", "trailing-", "under_score", "dot.ted", "sp ace"])(
    "the invalid name %p is refused",
    async (subdomain) => {
      const tunnel = await FakeTunnel.open(server);

      tunnel.send({ type: "register", token: TOKEN, subdomain });

      expect(await tunnel.expect("error")).toMatchObject({ code: "REGISTER_FAILED" });
      await tunnel.close();
    },
  );

  test("a name is free again after its tunnel leaves", async () => {
    const first = await FakeTunnel.register(server);
    await first.tunnel.close();
    await waitFor(async () => (await visit(first.host)) === 404, "the name to be released");

    const second = await FakeTunnel.register(server, { name: first.name });

    expect(await visitThrough(second.tunnel, second.host, "/reused")).toBe("served /reused");
    await second.tunnel.close();
  });
});

describe("messages", () => {
  test.each([
    ["text that is not JSON", "{not json"],
    ["an unknown type", '{"type":"nonsense"}'],
    ["a register without a token", '{"type":"register"}'],
    ["a JSON array", "[1,2,3]"],
  ])("%s is answered with an error and the socket stays open", async (_, raw) => {
    const tunnel = await FakeTunnel.open(server);

    tunnel.sendRaw(raw);

    expect(await tunnel.expect("error")).toEqual({ type: "error", message: "Invalid message" });
    await tunnel.settle();
    await tunnel.close();
  });

  test("a ping is answered with a pong", async () => {
    const tunnel = await FakeTunnel.open(server);

    tunnel.send({ type: "ping" });

    expect(await tunnel.next()).toEqual({ type: "pong" });
    await tunnel.close();
  });

  test("a response from a socket that never registered is refused and the socket closed", async () => {
    const tunnel = await FakeTunnel.open(server);

    tunnel.send({ type: "response", id: "nothing", status: 200, headers: {} });

    expect(await tunnel.expect("error")).toMatchObject({ code: "NOT_REGISTERED" });
    await tunnel.closed;
  });

  test("a response for the request of another tunnel is ignored", async () => {
    const owner = await FakeTunnel.register(server);
    const other = await FakeTunnel.register(server);
    const connection = await RawConnection.open(server.port);
    connection.write(requestText({ host: owner.host, path: "/mine" }));
    const request = await owner.tunnel.nextRequest("/mine");

    other.tunnel.respond(request, { body: "intruder" });
    await other.tunnel.settle();
    owner.tunnel.respond(request, { body: "owner" });
    const response = await connection.readResponse();
    connection.destroy();

    expect(response.body.toString()).toBe("owner");
    await other.tunnel.close();
    await owner.tunnel.close();
  });
});

describe("the Origin of a tunnel upgrade", () => {
  async function upgradeStatus(origin: string | undefined): Promise<number> {
    const { connection, response } = await requestUpgrade(server.port, {
      host: server.domain,
      path: "/ws",
      headers: [`X-Forwarded-For: ${distinctClientAddress()}`, ...(origin === undefined ? [] : [`Origin: ${origin}`])],
    });
    connection.destroy();

    return response.status;
  }

  test("no Origin is accepted", async () => {
    const status = await upgradeStatus(undefined);

    expect(status).toBe(101);
  });

  test("the Origin of the server domain is accepted, whatever its case", async () => {
    const status = await upgradeStatus(`https://${server.domain.toUpperCase()}`);

    expect(status).toBe(101);
  });

  test.each([
    ["another site", () => "https://evil.example"],
    ["a subdomain", () => `https://${server.hostOf("sub")}`],
    ["another port", () => `https://${server.domain}:8443`],
    ["the opaque origin null", () => "null"],
  ])("%s is refused with 403", async (_, origin) => {
    const status = await upgradeStatus(origin());

    expect(status).toBe(403);
  });

  test.skipIf(judgesBunServer)("an empty Origin is refused with 403", async () => {
    const status = await upgradeStatus("");

    expect(status).toBe(403);
  });
});

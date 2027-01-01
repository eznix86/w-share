import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnServer, TEST_TIMEOUT_MS, type ServerUnderTest } from "./harness.ts";
import { RawConnection, requestText } from "./raw-http.ts";
import { encodeFrame, OPCODE, readFrame, requestUpgrade, type FrameOptions } from "./raw-websocket.ts";
import { distinctClientAddress, FakeTunnel } from "./tunnel.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

let server: ServerUnderTest;
let tunnel: FakeTunnel;
let host: string;

beforeAll(async () => {
  server = await spawnServer();
  ({ tunnel, host } = await FakeTunnel.register(server));
});

afterAll(async () => {
  await server?.stop();
});

let normalRequests = 0;

async function normalRequestWorks(): Promise<boolean> {
  normalRequests += 1;
  const path = `/after-abuse-${normalRequests}`;
  const connection = await RawConnection.open(server.port);
  connection.write(requestText({ host, path }));
  tunnel.respond(await tunnel.nextRequest(path), { body: "fine" });
  const response = await connection.readResponse();
  connection.destroy();

  return response.status === 200 && response.body.toString() === "fine";
}

const badFrames: [string, number, FrameOptions][] = [
  ["an unmasked frame", 1002, { opcode: OPCODE.text, payload: Buffer.from('{"type":"ping"}'), masked: false }],
  ["a reserved bit", 1002, { opcode: OPCODE.text, payload: Buffer.from('{"type":"ping"}'), reservedBits: 4 }],
  ["a reserved opcode", 1002, { opcode: 3 }],
  ["a length of four exabytes", 1009, { opcode: OPCODE.binary, declaredLength: 1n << 62n }],
  ["text that is not UTF-8", 1007, { opcode: OPCODE.text, payload: Buffer.from([0xff, 0xfe, 0xfd]) }],
];

async function closeCodeFor(connection: RawConnection, frame: FrameOptions): Promise<number> {
  connection.write(encodeFrame(frame));
  const reply = await readFrame(connection);
  connection.destroy();

  if (reply.opcode !== OPCODE.close) {
    throw new Error(`Expected a close frame, got opcode ${reply.opcode}`);
  }

  return reply.payload.readUInt16BE(0);
}

describe("a broken frame on a tunnel socket", () => {
  test.each(badFrames)("%s closes it with %i and the server still serves", async (_, code, frame) => {
    const { connection } = await requestUpgrade(server.port, {
      host: server.domain,
      path: "/ws",
      headers: [`X-Forwarded-For: ${distinctClientAddress()}`],
    });

    const received = await closeCodeFor(connection, frame);

    expect(received).toBe(code);
    expect(await normalRequestWorks()).toBe(true);
  });
});

describe("a broken frame on a browser socket", () => {
  test.each(badFrames)("%s closes it with %i and the tunnel is told", async (_, code, frame) => {
    const { connection } = await requestUpgrade(server.port, { host, path: "/browser-abuse" });
    const opened = await tunnel.nextProxyOpen();

    const received = await closeCodeFor(connection, frame);

    expect(received).toBe(code);
    expect(await tunnel.expect("ws-proxy-close")).toMatchObject({ id: opened.id });
    expect(await normalRequestWorks()).toBe(true);
  });
});

describe("requests that stop half way", () => {
  test.each([
    ["inside the headers", () => `GET / HTTP/1.1\r\nHost: ${host}\r\nx-half`],
    ["inside a body with a length", () => requestText({ method: "POST", host, headers: ["Content-Length: 100"], body: "abc" })],
    ["inside a chunk", () => requestText({ method: "POST", host, headers: ["Transfer-Encoding: chunked"], body: "ff\r\nabc" })],
  ])("a visitor that closes %s leaves the server working", async (_, partial) => {
    const connection = await RawConnection.open(server.port);
    connection.write(partial());

    connection.end();
    await connection.closed;

    expect(await normalRequestWorks()).toBe(true);
  });
});

describe("ambiguous requests", () => {
  test("Content-Length together with Transfer-Encoding leaves the server working", async () => {
    const connection = await RawConnection.open(server.port);

    connection.write(
      requestText({
        method: "POST",
        host: server.domain,
        headers: ["Content-Length: 4", "Transfer-Encoding: chunked", "Connection: close"],
        body: "0\r\n\r\n",
      }),
    );
    await connection.readResponse();
    connection.destroy();

    expect(await normalRequestWorks()).toBe(true);
  });

  test.each([
    ["two Host headers", () => `GET / HTTP/1.1\r\nHost: ${host}\r\nHost: ${server.domain}\r\n\r\n`],
    ["no Host header", () => "GET / HTTP/1.1\r\n\r\n"],
    ["a space before a colon", () => `GET / HTTP/1.1\r\nHost : ${host}\r\n\r\n`],
    ["two different Content-Lengths", () => requestText({ method: "POST", host, headers: ["Content-Length: 1", "Content-Length: 2"], body: "ab" })],
    ["a folded header line", () => requestText({ host, headers: ["x-a: 1", "  2"] })],
  ])("%s is refused with 400 and the server still serves", async (_, request) => {
    const connection = await RawConnection.open(server.port);

    connection.write(request());
    const response = await connection.readResponse();
    connection.destroy();

    expect(response.status).toBe(400);
    expect(await normalRequestWorks()).toBe(true);
  });
});

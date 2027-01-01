import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnServer, TEST_TIMEOUT_MS, type ServerUnderTest } from "./harness.ts";
import { RawConnection, requestText } from "./raw-http.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

const ADDRESSES = ["127.0.0.1", "::1"];

let server: ServerUnderTest;

afterEach(async () => {
  await server?.stop();
});

async function openedAndAnswered(address: string): Promise<{ connection: RawConnection; status: number }> {
  const connection = await RawConnection.open(server.port, address);
  connection.write(requestText({ host: server.domain, path: "/health" }));
  const { status } = await connection.readResponse();

  return { connection, status };
}

test("starts again at once on the same port while a connection was open at the stop", async () => {
  server = await spawnServer();
  const open = await Promise.all(ADDRESSES.map(openedAndAnswered));

  const terminated = server.terminate();
  await Promise.all(open.map(({ connection }) => connection.readUntilClosed()));
  open.forEach(({ connection }) => connection.destroy());
  await terminated;
  server = await spawnServer({ port: server.port });
  const again = await Promise.all(ADDRESSES.map(openedAndAnswered));

  expect(again.map(({ status }) => status)).toEqual([200, 200]);
  again.forEach(({ connection }) => connection.destroy());
});

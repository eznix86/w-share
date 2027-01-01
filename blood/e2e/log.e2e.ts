import { expect, setDefaultTimeout, test } from "bun:test";
import { spawnServer, TEST_TIMEOUT_MS } from "./harness.ts";
import { logEveryEvent, RECORDED_LINES } from "./log-lines.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

test("every event is logged with the fields and level of the Bun server", async () => {
  const recorded = (await Bun.file(RECORDED_LINES).text()).trimEnd().split("\n");
  const server = await spawnServer();

  try {
    const lines = await logEveryEvent(server);

    expect(lines).toEqual(recorded);
  } finally {
    await server.stop();
  }
});

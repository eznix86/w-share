import { RawConnection } from "../../raw-http.ts";
import { FakeTunnel } from "../../tunnel.ts";
import type { Check } from "./check.ts";
import { cpuSeconds, inBatches, openDescriptors, settledDescriptors } from "./native.ts";

const SILENT = 50;
const HALF_A_REQUEST = 25;
const TUNNELS = 25;
const SETTLE_MS = 1_000;
const WINDOW_SECONDS = 10;
const PERCENT_LIMIT = 5;

export const idleCpuCheck: Check = {
  name: "CPU with 100 idle connections",
  async run(server) {
    const start = await settledDescriptors(server);

    await inBatches(SILENT, 10, async () => {
      await RawConnection.open(server.port);
    });
    await inBatches(HALF_A_REQUEST, 10, async () => {
      (await RawConnection.open(server.port)).write(`GET / HTTP/1.1\r\nHost: ${server.domain}\r\n`);
    });
    await inBatches(TUNNELS, 10, async () => {
      await FakeTunnel.register(server);
    });
    await Bun.sleep(SETTLE_MS);

    const before = cpuSeconds(server);
    await Bun.sleep(WINDOW_SECONDS * 1_000);
    const percent = ((cpuSeconds(server) - before) / WINDOW_SECONDS) * 100;
    const held = openDescriptors(server) - start;
    const wanted = SILENT + HALF_A_REQUEST + TUNNELS;

    return {
      passed: percent < PERCENT_LIMIT && held === wanted,
      measured: `${percent.toFixed(1)}% of one CPU over ${WINDOW_SECONDS}s, ${held} held`,
      limit: `under ${PERCENT_LIMIT}%, ${wanted} held`,
    };
  },
};

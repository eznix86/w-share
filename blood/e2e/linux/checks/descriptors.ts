import { waitFor } from "../../harness.ts";
import { FakeTunnel } from "../../tunnel.ts";
import type { Check } from "./check.ts";
import { inBatches, isHealthy, openDescriptors, settledDescriptors } from "./native.ts";

const SHORT_CONNECTIONS = 1_000;
const WEB_SOCKETS = 200;
const BATCH = 20;
const RELEASE_LIMIT_MS = 15_000;

export const descriptorCheck: Check = {
  name: "open descriptors return to the start value",
  async run(server) {
    const start = await settledDescriptors(server);
    const answers = await inBatches(SHORT_CONNECTIONS, BATCH, () => isHealthy(server));
    const healthy = answers.filter(Boolean).length;
    await inBatches(WEB_SOCKETS, BATCH, async (index) => {
      const tunnel = index % 2 === 0 ? (await FakeTunnel.register(server)).tunnel : await FakeTunnel.open(server);

      await tunnel.close();
    });
    await waitFor(() => openDescriptors(server) === start, "descriptors to be released", RELEASE_LIMIT_MS).catch(() => {});
    const end = openDescriptors(server);

    return {
      passed: end === start && healthy === SHORT_CONNECTIONS,
      measured: `${start} before, ${end} after, ${healthy}/${SHORT_CONNECTIONS} answered, ${WEB_SOCKETS} WebSockets`,
      limit: "same count, all answered",
    };
  },
};

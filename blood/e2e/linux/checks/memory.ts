import { exchange, requestText } from "../../raw-http.ts";
import { FakeTunnel } from "../../tunnel.ts";
import type { Check } from "./check.ts";
import { inBatches, residentKiB } from "./native.ts";

const WARM_UP = 1_000;
const REQUESTS = 5_000;
const BATCH = 20;
const GROWTH_LIMIT_KIB = 8 * 1024;
const REQUEST_BODY = "q".repeat(1_024);
const RESPONSE_BODY = "r".repeat(4_096);

export const memoryCheck: Check = {
  name: "resident memory over 5,000 tunnelled requests",
  async run(server) {
    const { tunnel, host } = await FakeTunnel.register(server);
    const request = requestText({
      method: "POST",
      path: "/echo",
      host,
      headers: [`Content-Length: ${REQUEST_BODY.length}`],
      body: REQUEST_BODY,
    });
    const roundTrip = async () => {
      const response = exchange(server.port, request);

      tunnel.respond(await tunnel.nextRequest(), { body: RESPONSE_BODY });

      return (await response).body.length === RESPONSE_BODY.length;
    };

    const warmUp = await inBatches(WARM_UP, BATCH, roundTrip);
    const start = residentKiB(server);
    const measuredRequests = await inBatches(REQUESTS, BATCH, roundTrip);
    const end = residentKiB(server);
    const answered = [...warmUp, ...measuredRequests].filter(Boolean).length;

    return {
      passed: end - start < GROWTH_LIMIT_KIB && answered === WARM_UP + REQUESTS,
      measured: `${start} KiB after ${WARM_UP}, ${end} KiB after ${REQUESTS} more, ${answered}/${WARM_UP + REQUESTS} answered`,
      limit: `growth under ${GROWTH_LIMIT_KIB} KiB, all answered`,
    };
  },
};

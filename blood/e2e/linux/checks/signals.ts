import { withDeadline } from "../../harness.ts";
import { RawConnection } from "../../raw-http.ts";
import { FakeTunnel } from "../../tunnel.ts";
import type { Check } from "./check.ts";

const STOP_LIMIT_MS = 5_000;

function stopsOn(signal: "SIGTERM" | "SIGINT"): Check {
  return {
    name: `${signal} with a tunnel and an idle connection open`,
    async run(server) {
      await FakeTunnel.register(server);
      await RawConnection.open(server.port);
      const { child } = server.program;

      child.kill(signal);
      await withDeadline(child.exited, "the server to exit", STOP_LIMIT_MS).catch(() => {});

      return {
        passed: child.exitCode === 0,
        measured: child.exitCode === null && child.signalCode === null ? "still running" : `exit ${child.exitCode ?? child.signalCode}`,
        limit: `exit 0 within ${STOP_LIMIT_MS / 1000}s`,
      };
    },
  };
}

export const signalChecks = [stopsOn("SIGTERM"), stopsOn("SIGINT")];

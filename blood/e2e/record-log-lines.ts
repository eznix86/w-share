import { spawnServer } from "./harness.ts";
import { logEveryEvent, RECORDED_LINES } from "./log-lines.ts";

const server = await spawnServer();

try {
  const lines = await logEveryEvent(server);

  await Bun.write(RECORDED_LINES, `${lines.join("\n")}\n`);
  console.log(`Recorded ${lines.length} lines`);
} finally {
  await server.stop();
}

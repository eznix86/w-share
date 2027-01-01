import type { Check } from "./check.ts";
import { descriptorCheck } from "./descriptors.ts";
import { idleCpuCheck } from "./idle-cpu.ts";
import { memoryCheck } from "./memory.ts";
import { startNative } from "./native.ts";
import { refusedUploadCheck } from "./refused-upload.ts";
import { signalChecks } from "./signals.ts";

const checks: Check[] = [...signalChecks, descriptorCheck, idleCpuCheck, refusedUploadCheck, memoryCheck];

let failed = 0;

for (const check of checks) {
  const server = await startNative();

  try {
    const { passed, measured, limit } = await check.run(server);

    failed += passed ? 0 : 1;
    console.log(`${passed ? "PASS" : "FAIL"} ${check.name}: ${measured} (limit: ${limit})`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL ${check.name}: ${String(error)}\n${server.program.output()}`);
  } finally {
    await server.stop();
  }
}

process.exit(failed === 0 ? 0 : 1);

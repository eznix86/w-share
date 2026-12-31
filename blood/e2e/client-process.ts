import { z } from "zod";
import { startClient } from "../../src/client/index.ts";
import { parseHostHeaderOption } from "../../src/shared/utils.ts";

const { E2E_SERVER_URL, E2E_TOKEN, E2E_TARGET, E2E_NAME, E2E_HOST_HEADER, E2E_BASIC_AUTH } = process.env;

if (!E2E_SERVER_URL || !E2E_TOKEN || !E2E_TARGET || !E2E_NAME) {
  throw new Error("E2E_SERVER_URL, E2E_TOKEN, E2E_TARGET and E2E_NAME are required");
}

const basicAuthSchema = z.object({ username: z.string(), password: z.string() });

process.stdin.on("end", () => process.exit(0));
process.stdin.resume();

await startClient({
  server: E2E_SERVER_URL,
  token: E2E_TOKEN,
  target: E2E_TARGET,
  subdomain: E2E_NAME,
  basicAuth: E2E_BASIC_AUTH ? basicAuthSchema.parse(JSON.parse(E2E_BASIC_AUTH)) : undefined,
  hostHeader: parseHostHeaderOption(E2E_HOST_HEADER),
  qr: false,
});

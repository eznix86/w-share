import { createConnection } from "node:net";
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { z } from "zod";
import { judgesBunServer, spawnServer, TEST_TIMEOUT_MS, waitFor, withDeadline, type ServerUnderTest } from "./harness.ts";
import { requestText } from "./raw-http.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

const PIPELINED = 1_000;
const PAUSE_EVERY_BYTES = 1_048_576;
const PAUSE_MS = 20;

const loggedPathSchema = z.looseObject({ event: z.literal("subdomain_not_found"), path: z.string() });

let server: ServerUnderTest;

beforeEach(async () => {
  server = await spawnServer();
});

afterEach(async () => {
  await server?.stop();
});

function loggedPaths(): string[] {
  return server
    .stdout()
    .split("\n")
    .filter((line) => line.includes('"subdomain_not_found"'))
    .map((line) => loggedPathSchema.parse(JSON.parse(line)).path);
}

async function readAnswersSlowly(requests: string): Promise<string[]> {
  const socket = createConnection({ port: server.port, host: "127.0.0.1", allowHalfOpen: true });
  const statusLines: string[] = [];
  let buffered = Buffer.alloc(0);
  let sincePause = 0;

  socket.on("data", (chunk: Buffer) => {
    buffered = Buffer.concat([buffered, chunk]);

    for (let split = buffered.indexOf("\r\n\r\n"); split !== -1; split = buffered.indexOf("\r\n\r\n")) {
      const head = buffered.subarray(0, split).toString("latin1");
      const end = split + 4 + Number(/content-length: (\d+)/i.exec(head)?.[1]);

      if (buffered.length < end) {
        break;
      }

      statusLines.push(head.slice(0, head.indexOf("\r\n")).trim());
      buffered = buffered.subarray(end);
    }

    sincePause += chunk.length;

    if (sincePause >= PAUSE_EVERY_BYTES) {
      sincePause = 0;
      socket.pause();
      setTimeout(() => socket.resume(), PAUSE_MS);
    }
  });

  const ended = new Promise<void>((resolve, reject) => {
    socket.once("end", resolve);
    socket.once("error", reject);
  });

  socket.end(requests);

  try {
    await withDeadline(ended, "every pipelined answer", TEST_TIMEOUT_MS);
  } finally {
    socket.destroy();
  }

  return statusLines;
}

test.skipIf(judgesBunServer)("a slow visitor that pipelines a thousand requests and ends gets every answer in order", async () => {
  const paths = Array.from({ length: PIPELINED }, (_, index) => `/${index}`);

  const statusLines = await readAnswersSlowly(paths.map((path) => requestText({ host: server.hostOf("nobody"), path })).join(""));

  expect(statusLines).toEqual(Array.from({ length: PIPELINED }, () => "HTTP/1.1 404"));
  await waitFor(() => loggedPaths().length >= PIPELINED, "every request in the log");
  expect(loggedPaths()).toEqual(paths);
});

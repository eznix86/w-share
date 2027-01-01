import { z } from "zod";
import { Browser } from "./browser.ts";
import { TOKEN, waitFor, type ServerUnderTest } from "./harness.ts";
import { exchange, requestText } from "./raw-http.ts";
import { FakeTunnel } from "./tunnel.ts";

export const RECORDED_LINES = `${import.meta.dir}/log-lines.jsonl`;

const AUTH_FAILURE_LIMIT = 10;
const UPGRADE_LIMIT = 20;
const TUNNEL_NAME = "fixture-name";
const EVENTS = [
  "server_started",
  "root_not_found",
  "subdomain_not_found",
  "ws_upgrade_failed",
  "ws_origin_rejected",
  "ws_upgrade_accepted",
  "ws_invalid_message",
  "ws_response_from_unregistered_client",
  "ws_auth_failed",
  "auth_check_succeeded",
  "tunnel_registered",
  "request_forwarded",
  "request_completed",
  "ws_proxy_upgraded",
  "tunnel_disconnected",
  "ws_auth_rate_limited",
  "ws_upgrade_rate_limited",
];

const lineSchema = z.looseObject({ level: z.number(), time: z.iso.datetime({ precision: 3 }), event: z.string(), msg: z.string() });

function upgradeRequest(server: ServerUnderTest, ip: string, headers: string[] = []): string {
  return requestText({ host: server.domain, path: "/ws", headers: [`X-Forwarded-For: ${ip}`, ...headers] });
}

async function visit(server: ServerUnderTest, host: string, path: string, ip: string): Promise<void> {
  await exchange(server.port, requestText({ host, path, headers: [`X-Forwarded-For: ${ip}`] }));
}

async function tunnelFrom(server: ServerUnderTest, ip: string): Promise<FakeTunnel> {
  return FakeTunnel.open(server, { address: { ip } });
}

async function provokeRefusals(server: ServerUnderTest): Promise<void> {
  await visit(server, server.domain, "/nothing-here", "203.0.113.1");
  await visit(server, server.hostOf("nobody"), "/x", "203.0.113.2");
  await exchange(server.port, upgradeRequest(server, "203.0.113.3"));
  await exchange(server.port, upgradeRequest(server, "203.0.113.4", ["Origin: https://elsewhere.test"]));
}

async function provokeTunnelTroubles(server: ServerUnderTest): Promise<void> {
  const confused = await tunnelFrom(server, "203.0.113.5");
  confused.sendRaw("not a message");
  await confused.expect("error");
  confused.send({ type: "response", id: "r1", status: 200, headers: {} });
  await confused.closed;

  const checking = await tunnelFrom(server, "203.0.113.6");
  checking.send({ type: "auth-check", token: TOKEN });
  await checking.closed;

  for (let attempt = 0; attempt <= AUTH_FAILURE_LIMIT; attempt += 1) {
    const guessing = await tunnelFrom(server, "203.0.113.7");
    guessing.send({ type: "register", token: "a-wrong-token" });
    await guessing.closed;
  }

  for (let attempt = 0; attempt <= UPGRADE_LIMIT; attempt += 1) {
    await exchange(server.port, upgradeRequest(server, "203.0.113.8"));
  }
}

async function useTunnel(server: ServerUnderTest): Promise<void> {
  const tunnel = await tunnelFrom(server, "203.0.113.9");
  tunnel.send({ type: "register", token: TOKEN, subdomain: TUNNEL_NAME });
  await tunnel.expect("registered");

  const answered = visit(server, server.hostOf(TUNNEL_NAME), "/page", "203.0.113.10");
  tunnel.respond(await tunnel.nextRequest("/page"), { body: "answered" });
  await answered;

  const browser = await Browser.open(server, { host: server.hostOf(TUNNEL_NAME), path: "/live" });
  await tunnel.nextProxyOpen();
  await tunnel.close();
  browser.socket.close();
}

function fixed(line: string, server: ServerUnderTest): string {
  const parsed = z.record(z.string(), z.unknown()).parse(JSON.parse(line));
  lineSchema.parse(parsed);
  const replaced = Object.entries(parsed).map(([name, value]) => {
    if (name === "time") return [name, "2027-01-01T00:00:00.000Z"];
    if (name === "request_id") return [name, "0123456789ab"];
    if (name === "duration_ms") return [name, typeof value === "number" ? 0 : value];
    if (name === "port") return [name, value === server.port ? 8080 : value];
    if (typeof value === "string") return [name, value.replaceAll(server.domain, "share.test")];

    return [name, value];
  });

  return JSON.stringify(Object.fromEntries(replaced));
}

function loggedLines(text: string): string[] {
  return text.split("\n").slice(0, -1);
}

function isComplete(text: string): boolean {
  const lines = loggedLines(text).map((line) => lineSchema.parse(JSON.parse(line)));
  const seen = new Set(lines.map((line) => line.event));
  const tunnelLeft = lines.some((line) => line.event === "tunnel_disconnected" && line.subdomain === TUNNEL_NAME);

  return tunnelLeft && EVENTS.every((event) => seen.has(event));
}

export async function logEveryEvent(server: ServerUnderTest): Promise<string[]> {
  await provokeRefusals(server);
  await provokeTunnelTroubles(server);
  await useTunnel(server);
  await waitFor(() => isComplete(server.stdout()), `a line for every event\n${server.stdout()}`);

  return [...new Set(loggedLines(server.stdout()).map((line) => fixed(line, server)))].sort();
}

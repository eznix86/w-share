import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { certFiles, makeCertificates } from "../localtls/e2e/certificates.ts";
import { cleanUp, run, scratch } from "../localtls/e2e/sandbox.ts";
import { freePort } from "../localtls/e2e/servers.ts";
import { site, slowStart, type Version } from "./e2e/sites.ts";

setDefaultTimeout(60_000);

const WORKSPACE = join(import.meta.dir, "..");
const probe = join(scratch, "local-wire-probe");

beforeAll(async () => {
  const workspace = await Bun.file(join(WORKSPACE, "workspace.blood")).text();
  const version = /toolchain: "([^"]+)"/.exec(workspace)![1];
  await run(["mise", "x", `github:anomalyco/blood@${version}`, "--", "blood", "build", "local_wire/probe", "--release", "-o", probe], WORKSPACE);
  await makeCertificates();
}, 600_000);

afterAll(cleanUp);

async function wireTo(host: string, scheme: "http" | "https", work: string, ...addresses: string[]): Promise<string[]> {
  const out = await run([probe, certFiles("ca").certFile, "localhost", scheme, host, work, ...addresses]);
  return out.trim().split("\n");
}

const wire = (scheme: "http" | "https", work: string, ...addresses: string[]) => wireTo("localhost", scheme, work, ...addresses);

const v4 = (port: number) => `127.0.0.1:${port}`;

const kinds = [
  ["http", "plain", "TLSv1.3", 1],
  ["https", "good", "TLSv1.3", 1],
  ["https", "self", "TLSv1.3", 2],
  ["https", "good", "TLSv1.2", 2],
  ["https", "self", "TLSv1.2", 2],
] as const;

describe.each(kinds)("over %s with the %s certificate and %s", (scheme, cert, version, sockets) => {
  test("a call with a large body is answered", async () => {
    const server = await site(cert, "count", version as Version);

    const out = await wire(scheme, "post:4000000", v4(server.port));

    expect(out).toEqual(["received 200 4000000", `sockets ${sockets}`]);
    expect(server.requests()).toBe(1);
  });

  test("a WebSocket echoes a large message and closes", async () => {
    const server = await site(cert, "echo", version as Version);

    const out = await wire(scheme, "echo:1000000", v4(server.port));

    expect(out).toEqual(["message 1000000 same=true", "closed 1000", `sockets ${sockets}`]);
  });
});

test("IPv6 that refuses is followed by IPv4", async () => {
  const server = await site("plain", "count");

  const out = await wire("http", "get", `[::1]:${server.port}`, v4(server.port));

  expect(out).toEqual(["received 200 0", "sockets 2"]);
});

test("an address that refuses is followed by the next one", async () => {
  const server = await site("good", "count");

  const out = await wire("https", "post:10", v4(freePort()), v4(server.port));

  expect(out).toEqual(["received 200 10", "sockets 2"]);
  expect(server.requests()).toBe(1);
});

test("a port that nobody listens on cannot be connected", async () => {
  const out = await wire("http", "get", v4(freePort()));

  expect(out).toEqual(["failed Failure.CannotConnect", "sockets 1"]);
});

test.each([
  ["http", "plain"],
  ["https", "self"],
] as const)("a %s site that answers slowly is waited for", async (scheme, cert) => {
  const server = await site(cert, "slow");

  const out = await wire(scheme, "get", v4(server.port));

  expect(out[0]).toBe("received 200 10");
});

test("a 413 over http during an upload arrives", async () => {
  const server = await site("plain", "reject");

  const out = await wire("http", "post:10000000", v4(server.port));

  expect(out).toEqual(["received 413 0", "sockets 1"]);
});

test("a WebSocket over https to a site that reads no more ends after the close wait and at most the finish limit", async () => {
  const server = await site("good", "deaf");
  const from = performance.now();

  const out = await wire("https", "flood:8", v4(server.port));

  const seconds = (performance.now() - from) / 1000;
  expect(out).toEqual(["message 2 same=true", "closed 1000", "sockets 1"]);
  expect(seconds).toBeGreaterThan(4.5);
  expect(seconds).toBeLessThan(25);
});

test.each([
  ["good", 1],
  ["self", 2],
] as const)("a first address that needs 4 seconds for TLS with the %s certificate is waited for", async (cert, sockets) => {
  const first = await site(cert, "count");
  const second = await site(cert, "count");

  const out = await wire("https", "post:10", v4(slowStart(first.port, 4000)), v4(second.port));

  expect(out).toEqual(["received 200 10", `sockets ${sockets}`]);
  expect(first.requests()).toBe(1);
  expect(second.requests()).toBe(0);
});

test("a first address that needs more than 10 seconds for TLS gives way to the next one", async () => {
  const first = await site("good", "count");
  const second = await site("good", "count");

  const out = await wire("https", "post:10", v4(slowStart(first.port, 12_000)), v4(second.port));

  expect(out).toEqual(["received 200 10", "sockets 2"]);
  expect(second.requests()).toBe(1);
});

test("a name that is not local is refused with a self-signed certificate and gets no request", async () => {
  const server = await site("self", "count");

  const out = await wireTo("127.0.0.1", "https", "post:10", v4(server.port));

  expect(out).toEqual(["failed Failure.CertificateRefused", "sockets 1"]);
  expect(server.requests()).toBe(0);
});

test.each(["good", "self"] as const)("a paused wire over https with the %s certificate goes on with what it holds", async (cert) => {
  const server = await site(cert, "burst");

  const out = await wire("https", "burst:20", v4(server.port));

  expect(out).toEqual(["messages 20", "closed 1000", `sockets ${cert === "good" ? 1 : 2}`]);
});

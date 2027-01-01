import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { certFiles, makeCertificates, type CertName } from "../localtls/e2e/certificates.ts";
import { cleanUp, run, scratch } from "../localtls/e2e/sandbox.ts";
import { freePort, rawServer } from "../localtls/e2e/servers.ts";
import { peer, type Version } from "./e2e/peers.ts";

setDefaultTimeout(60_000);

const WORKSPACE = join(import.meta.dir, "..");
const probe = join(scratch, "line-probe");

const MIB = 1024 * 1024;

beforeAll(async () => {
  const workspace = await Bun.file(join(WORKSPACE, "workspace.blood")).text();
  const version = /toolchain: "([^"]+)"/.exec(workspace)![1];
  await run(["mise", "x", `github:anomalyco/blood@${version}`, "--", "blood", "build", "line/probe", "--release", "-o", probe], WORKSPACE);
  await makeCertificates();
}, 600_000);

afterAll(cleanUp);

type Spec = { rule: string; port: number; host?: string; send?: number; max?: number; expect?: number };

async function lines(...specs: Spec[]): Promise<string[]> {
  const args = specs.map((s) => [s.rule, s.host ?? "localhost", s.port, s.send ?? 0, s.max ?? 65536, s.expect ?? 0].join(","));
  const out = await run([probe, certFiles("ca").certFile, "localhost", ...args]);
  return out.trim().split("\n");
}

const clean = (rule: string, received: number, token = 1) => `${token} ${rule} received=${received} same=true end=clean`;
const unverifiable: Array<[CertName, string]> = [
  ["self", "UnknownIssuer"],
  ["selfexpired", "UnknownIssuer"],
  ["expired", "Expired"],
  ["wrong", "NameMismatch"],
];

describe("the checked rule", () => {
  test("talks to a server with a good certificate", async () => {
    const server = await peer("good", "echo");

    const out = await lines({ rule: "checked", port: server.port, send: 100 });

    expect(out).toEqual([clean("checked", 100)]);
  });

  test.each(unverifiable)("refuses the %s certificate and sends nothing", async (cert, fault) => {
    const server = await peer(cert, "echo");

    const out = await lines({ rule: "checked", port: server.port, send: 100 });

    expect(out).toHaveLength(1);
    expect(out[0]).toStartWith("1 checked received=0 same=true end=Failure.Certificate");
    expect(out[0]).toContain(`CertError.${fault}`);
    await server.gone(1);
    expect(server.arrived()).toBe(0);
  });

  test("ends on a TLS 1.2 server and never tries the local rule", async () => {
    const server = await peer("good", "echo", 0, "TLSv1.2");

    const out = await lines({ rule: "checked", port: server.port, send: 100 });

    expect(out).toHaveLength(1);
    expect(out[0]).toStartWith("1 checked received=0 same=true end=Failure.Version");
    await server.gone(1);
    expect(server.arrived()).toBe(0);
  });

  test("a bad certificate is refused while a local connection with a self-signed one is open", async () => {
    const local = await peer("self", "endLater", 5000);
    const bad = await Promise.all(unverifiable.map(([cert]) => peer(cert, "echo")));

    const out = await lines({ rule: "local", port: local.port }, ...bad.map((server) => ({ rule: "checked", port: server.port, send: 100 })));

    expect(out.at(-1)).toBe(clean("local", 5000));
    expect(out.slice(0, -1).filter((line) => line.includes("end=Failure.Certificate"))).toHaveLength(unverifiable.length);
    await Promise.all(bad.map((server) => server.gone(1)));
    expect(bad.map((server) => server.arrived())).toEqual([0, 0, 0, 0]);
  });
});

describe.each(["TLSv1.3", "TLSv1.2"] as Version[])("the local rule with %s", (version) => {
  test.each(unverifiable)("accepts the %s certificate", async (cert) => {
    const server = await peer(cert, "echo", 0, version);

    const out = await lines({ rule: "local", port: server.port, send: 100 });

    expect(out).toEqual([clean("local", 100)]);
  });

  test("a clean end and a connection cut inside a record are different", async () => {
    const whole = await peer("self", "greet", 6, version);
    const cut = await peer("self", "cutInside", 8000, version);

    const out = await lines({ rule: "local", port: whole.port }, { rule: "local", port: cut.port });

    expect(out).toContain(clean("local", 6, 1));
    expect(out).toContain("2 local received=6 same=true end=Failure.Reset");
  });

  test("bytes held decrypted are delivered while the peer stays quiet", async () => {
    const server = await peer("self", "hold", 40_000, version);

    const out = await lines({ rule: "local", port: server.port, max: 7, expect: 40_000 });

    expect(out).toEqual(["1 local received=40000 same=true end=enough"]);
  });
});

test("a local name is refused when it is not the name of the layer", async () => {
  const server = await peer("self", "echo");

  const out = await lines({ rule: "local", host: "other.test", port: server.port, send: 100 });

  expect(out[0]).toContain("NameMismatch");
  await server.gone(1);
  expect(server.arrived()).toBe(0);
});

test("a cut inside a record is not a clean end with the checked rule", async () => {
  const server = await peer("good", "cutInside", 8000);

  const out = await lines({ rule: "checked", port: server.port });

  expect(out).toEqual(["1 checked received=6 same=true end=Failure.Reset"]);
});

describe("a local site", () => {
  test("with a good certificate stays with the checked rule", async () => {
    const server = await peer("good", "echo");

    const out = await lines({ rule: "site", port: server.port, send: 100 });

    expect(out).toEqual([clean("checked", 100)]);
  });

  test.each(unverifiable)("with the %s certificate gets a new connection with the local rule", async (cert) => {
    const server = await peer(cert, "echo");

    const out = await lines({ rule: "site", port: server.port, send: 100 });

    expect(out).toHaveLength(2);
    expect(out[0]).toStartWith("1 checked refused Failure.Certificate");
    expect(out[1]).toBe(clean("local", 100));
    expect(server.arrived()).toBe(100);
  });

  test("that refuses the connection is not tried with the local rule", async () => {
    const out = await lines({ rule: "site", port: freePort(), send: 100 });

    expect(out).toEqual(["1 checked received=0 same=true end=Failure.Refused"]);
  });

  test.each(["self", "good"] as const)("with only TLS 1.2 and the %s certificate gets the local rule", async (cert) => {
    const server = await peer(cert, "echo", 0, "TLSv1.2");

    const out = await lines({ rule: "site", port: server.port, send: 100 });

    expect(out).toHaveLength(2);
    expect(out[0]).toStartWith("1 checked refused Failure.Version");
    expect(out[1]).toBe(clean("local", 100));
    expect(server.arrived()).toBe(100);
  });
});

test("a server that does not speak TLS looks like a version failure to the checked rule and ends after the local rule", async () => {
  const port = rawServer("garbage");

  const out = await lines({ rule: "site", port, send: 100 });

  expect(out).toHaveLength(2);
  expect(out[0]).toStartWith("1 checked refused Failure.Version");
  expect(out[1]).toStartWith("1 local received=0 same=true end=Failure.Tls");
});

test("a site that refuses both versions ends after the local rule", async () => {
  const port = rawServer("versionAlert");

  const out = await lines({ rule: "site", port, send: 100 });

  expect(out).toHaveLength(2);
  expect(out[0]).toStartWith("1 checked refused Failure.Version");
  expect(out[1]).toStartWith("1 local received=0 same=true end=Failure.Version");
});

test("a name that is not local is never tried with the local rule", async () => {
  const server = await peer("self", "echo");

  const out = await lines({ rule: "site", host: "127.0.0.1", port: server.port, send: 100 });

  expect(out).toHaveLength(1);
  expect(out[0]).toStartWith("1 checked received=0 same=true end=Failure.Certificate");
});

describe.each([
  ["checked", "good"],
  ["local", "self"],
  ["plain", "plain"],
] as Array<[string, CertName | "plain"]>)("finishing a %s line", (rule, cert) => {
  test("sends all accepted bytes to a slow peer, then the end", async () => {
    const server = await peer(cert, "slowSink");

    const out = await lines({ rule: `~${rule}`, port: server.port, send: 4 * MIB });

    expect(out).toEqual([`1 ${rule} received=0 same=true end=finished`]);
    await server.ended();
    expect(server.arrived()).toBe(4 * MIB);
  });

  test("a peer that says nothing sees the end", async () => {
    const server = await peer(cert, "hold");

    const out = await lines({ rule: `~${rule}`, port: server.port });

    expect(out).toEqual([`1 ${rule} received=0 same=true end=finished`]);
    await server.ended();
  });
});

test.each([
  ["checked", "good"],
  ["local", "self"],
] as Array<[string, CertName]>)("finishing a %s line while accepted bytes still wait sends every one of them", async (rule, cert) => {
  const server = await peer(cert, "slowSink");

  const out = await lines({ rule: `%${rule}`, port: server.port, send: 64 * MIB });

  const accepted = Number(/ accepted=(\d+) /.exec(out.join("\n"))?.[1]);
  expect(out).toEqual([`1 ${rule} received=0 same=true accepted=${accepted} end=finished`]);
  expect(accepted).toBeLessThan(64 * MIB);
  await server.ended();
  expect(server.arrived()).toBe(accepted);
});

test("finishing in the handshake just ends", async () => {
  const port = rawServer("silent");

  const out = await lines({ rule: "^checked", port, send: 100 });

  expect(out).toEqual(["1 checked received=0 same=true end=finished"]);
});

test.each([
  ["checked", "good", / lost=16384$/],
  ["local", "self", / lost=16384$/],
  ["plain", "plain", /end=timeout$/],
] as Array<[string, CertName | "plain", RegExp]>)("closing a %s line with a peer that stopped reading tells what was lost", async (rule, cert, ending) => {
  const server = await peer(cert, "deaf");

  const out = await lines({ rule, port: server.port, send: 32 * MIB });

  expect(out).toHaveLength(1);
  expect(out[0]).toContain("end=timeout");
  expect(out[0]).toMatch(ending);
});

test("an answer that came before the peer reset a plain line is read after the write failed", async () => {
  const server = await peer("plain", "refuseEarly", 13);

  const out = await lines({ rule: "!plain", port: server.port, send: 32 * MIB });

  expect(out).toHaveLength(1);
  expect(out[0]).toStartWith("1 plain received=13 ");
  expect(out[0]).toContain("end=Failure.Reset");
});

test.each([
  ["checked", "good"],
  ["local", "self"],
] as Array<[string, CertName]>)("a %s line whose second record fails says that the first one was taken", async (rule, cert) => {
  const server = await peer(cert, "hold");

  const out = await lines({ rule: `=${rule}`, port: server.port, send: 30_000 });

  expect(out).toEqual([`1 ${rule} received=0 same=true accepted=16384 end=Failure.Reset`]);
});

test.each([
  ["closes", "close", "end=Failure.Reset"],
  ["stays silent", "silent", "end=timeout"],
] as const)("a server that %s during the handshake ends the line", async (_title, behaviour, end) => {
  const port = rawServer(behaviour);

  const out = await lines({ rule: "site", port, send: 100 });

  expect(out).toHaveLength(1);
  expect(out[0]).toStartWith("1 checked received=0 same=true");
  expect(out[0]).toContain(end);
});

describe("load on one loop", () => {
  test.each([
    ["checked", "good"],
    ["local", "self"],
    ["plain", "plain"],
  ] as Array<[string, CertName | "plain"]>)("1 MiB goes both ways over a %s line with a slow peer", async (rule, cert) => {
    const server = await peer(cert, "slowEcho");

    const out = await lines({ rule, port: server.port, send: MIB });

    expect(out).toEqual([clean(rule, MIB)]);
    expect(server.arrived()).toBe(MIB);
  });

  test("50 local and 50 checked connections run at once", async () => {
    const local = await peer("self", "echo");
    const checked = await peer("good", "echo");

    const out = await lines({ rule: "*local", port: local.port, send: 20_000 }, { rule: "*checked", port: checked.port, send: 20_000 });

    expect(out).toHaveLength(100);
    expect(out.filter((line) => line.endsWith("received=20000 same=true end=clean"))).toHaveLength(100);
  });
});

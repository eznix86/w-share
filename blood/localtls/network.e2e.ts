import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { certFiles, makeCertificates, type CertName } from "./e2e/certificates.ts";
import { buildProbe, local, NAME, residentKilobytes, verified } from "./e2e/probe.ts";
import { cleanUp } from "./e2e/sandbox.ts";
import { freePort, https, plainHttp, rawServer, sServer, type Version } from "./e2e/servers.ts";
import { flipOneCiphertextByte } from "./e2e/tamper.ts";

setDefaultTimeout(60_000);

const UPLOAD_BYTES = 14 * 1024 * 1024;
const TAMPERED_BYTES = 1024 * 1024;
const SMALL_LINES = 3000;
const CONNECTIONS = 3000;
const RSS_GROWTH_LIMIT_KB = 1024;

beforeAll(async () => {
  await buildProbe();
  await makeCertificates();
}, 600_000);

afterAll(cleanUp);

const refusal = (fault: string) => `verified refused Error.Cert { fault: CertError.${fault}, depth: 0 }\n`;
const protocolRefusal = (rule: string, at: string) => `Error.Protocol { rule: Rule.${rule}, at: Phase.${at} }`;
const alertRefusal = (code: number, at: string) => `Error.Alert { code: ${code}, at: Phase.${at} }`;
const refused = (error: string) => `local refused Failure.Refused { error: ${error} }\n`;

const unverifiable: Array<[CertName, string]> = [
  ["self", "UnknownIssuer"],
  ["selfexpired", "UnknownIssuer"],
  ["expired", "Expired"],
  ["wrong", "NameMismatch"],
];

describe.each(["TLSv1.3", "TLSv1.2"] as const)("%s", (version) => {
  test.each([...unverifiable, ["selfca", "UnknownIssuer"], ["rsa", "UnknownIssuer"], ["good", ""]] as Array<[CertName, string]>)(
    "a local name reaches a server with the %s certificate",
    async (name) => {
      const port = await https(name, version);

      const out = await local("get", port);

      expect(out).toContain("local ok");
      expect(out).toEndWith(`${version}\n`);
    },
  );

  test("14 MiB arrive unchanged in both directions", async () => {
    const port = await https("self", version);

    const out = await local("upload", port, String(UPLOAD_BYTES));

    expect(out).toBe(`upload sent=${UPLOAD_BYTES} received=${UPLOAD_BYTES} same=true\n`);
  });

  test("one flipped ciphertext byte is refused", async () => {
    const port = await flipOneCiphertextByte(await https("self", version));

    const out = await local("upload", port, String(TAMPERED_BYTES));

    expect(out).toBe(`upload broken ${protocolRefusal("BadRecordMac", "Connected")}\n`);
  });

  test("an Ed25519 certificate is accepted", async () => {
    const port = await https("ed25519", version);

    const out = await local("get", port);

    expect(out).toEndWith(`${version}\n`);
  });

  test("a signature that does not match the certificate is refused", async () => {
    const { port } = await sServer("mismatched", version === "TLSv1.3" ? "-tls1_3" : "-tls1_2", "-www");

    const out = await local("get", port);

    const at = version === "TLSv1.3" ? "CertificateVerify" : "Certificate";
    expect(out).toBe(refused(protocolRefusal("BadCertificateVerify", at)));
  });

  test("many small records are each answered", async () => {
    const { port } = await sServer("self", version === "TLSv1.3" ? "-tls1_3" : "-tls1_2", "-rev");

    const out = await local("small", port, String(SMALL_LINES));

    expect(out).toBe(`small sent=${SMALL_LINES} matched=${SMALL_LINES}\n`);
  });
});

describe("tls.awslc in the same program", () => {
  test.each(unverifiable)("refuses the %s certificate", async (name, fault) => {
    const port = await https(name);

    const out = await verified(port);

    expect(out).toStartWith("verified refused");
    expect(out).toContain(`CertError.${fault}`);
  });

  test("accepts a certificate signed by its root", async () => {
    const port = await https("good");

    const out = await verified(port);

    expect(out).toContain("verified ok");
  });

  test("still refuses a TLS 1.2 server", async () => {
    const port = await https("good", "TLSv1.2");

    const out = await verified(port);

    expect(out).toStartWith("verified refused Error.Alert { code: 70");
  });
});

describe("TLS 1.2 cipher suites", () => {
  test.each([
    ["self", "ECDHE-ECDSA-AES128-GCM-SHA256"],
    ["self", "ECDHE-ECDSA-AES256-GCM-SHA384"],
    ["self", "ECDHE-ECDSA-CHACHA20-POLY1305"],
    ["rsa", "ECDHE-RSA-AES128-GCM-SHA256"],
    ["rsa", "ECDHE-RSA-AES256-GCM-SHA384"],
    ["rsa", "ECDHE-RSA-CHACHA20-POLY1305"],
  ] as Array<[CertName, string]>)("%s key with %s is accepted", async (name, cipher) => {
    const { port } = await sServer(name, "-tls1_2", "-cipher", cipher, "-www");

    const out = await local("get", port);

    expect(out).toContain(`Cipher is ${cipher}`);
  });

  test.each([
    ["self", "ECDHE-ECDSA-AES128-SHA256"],
    ["rsa", "ECDHE-RSA-AES256-SHA384"],
    ["rsa", "AES128-GCM-SHA256"],
  ] as Array<[CertName, string]>)("%s key with only %s is refused", async (name, cipher) => {
    const { port } = await sServer(name, "-tls1_2", "-cipher", cipher, "-www");

    const out = await local("get", port);

    expect(out).toBe(refused(alertRefusal(40, "ServerHello")));
  });

  test("a server that can sign only with RSA PKCS#1 is refused", async () => {
    const { port } = await sServer("rsa", "-tls1_2", "-sigalgs", "RSA+SHA256", "-www");

    const out = await local("get", port);

    expect(out).toBe(refused(protocolRefusal("BadSignatureScheme", "CertificateVerify")));
  });
});

describe("what a finished handshake reports", () => {
  test.each([
    ["self", "ECDHE-ECDSA-AES128-GCM-SHA256", "Aes128GcmSha256"],
    ["self", "ECDHE-ECDSA-AES256-GCM-SHA384", "Aes256GcmSha384"],
    ["self", "ECDHE-ECDSA-CHACHA20-POLY1305", "ChaCha20Poly1305Sha256"],
    ["rsa", "ECDHE-RSA-AES128-GCM-SHA256", "Aes128GcmSha256"],
    ["rsa", "ECDHE-RSA-AES256-GCM-SHA384", "Aes256GcmSha384"],
    ["rsa", "ECDHE-RSA-CHACHA20-POLY1305", "ChaCha20Poly1305Sha256"],
  ] as Array<[CertName, string, string]>)("%s key with TLS 1.2 %s reports %s", async (name, cipher, suite) => {
    const { port } = await sServer(name, "-tls1_2", "-cipher", cipher, "-www");

    const out = await local("inspect", port);

    expect(out).toStartWith(`suite=CipherSuite.${suite} `);
  });

  test("update_keys on TLS 1.2 fails and the session still works", async () => {
    const { port } = await sServer("self", "-tls1_2", "-www");

    const out = await local("inspect", port);

    expect(out).toContain("update_keys=Error.Disabled\nlocal ok");
    expect(out).toContain("Protocol  : TLSv1.2");
  });

  test("update_keys on TLS 1.3 rotates the key and the session still works", async () => {
    const { port } = await sServer("self", "-tls1_3", "-www");

    const out = await local("inspect", port);

    expect(out).toContain("update_keys=rotated\nlocal ok");
  });
});

describe("TLS 1.2 alerts and renegotiation", () => {
  const otherName = ["-servername", "other.invalid", "-cert2", certFiles("self").certFile, "-key2", certFiles("self").keyFile];

  test.each([
    ["a quiet server", []],
    ["a server that first sent a warning alert", otherName],
  ] as Array<[string, string[]]>)("%s that asks for renegotiation ends the session", async (_title, options) => {
    const server = await sServer("self", "-tls1_2", ...options);

    const reply = local("get", server.port);
    await server.printed("GET /");
    server.type("r");

    expect(await reply).toBe(`local broken ${protocolRefusal("Renegotiation", "Connected")}\n`);
  });

  test("a warning alert does not stop the handshake", async () => {
    const { port } = await sServer("self", "-tls1_2", ...otherName, "-www");

    const out = await local("get", port);

    expect(out).toContain("local ok");
  });

  test("a warning alert does not hide a later error", async () => {
    const port = rawServer("warningThenGarbage");

    const out = await local("get", port);

    expect(out).toBe("local refused Failure.NoTls\n");
  });
});

describe("failures", () => {
  test.each([
    ["a plain HTTP server", () => plainHttp(), "Failure.NoTls"],
    ["a server that sends garbage", () => rawServer("garbage"), "Failure.NoTls"],
    ["a server that closes during the handshake", () => rawServer("close"), "Failure.ConnectionClosed"],
    ["a server that stops answering", () => rawServer("silent"), "Failure.TimedOut"],
    ["a server that refuses the protocol version", () => rawServer("versionAlert"), "Failure.VersionNotSupported"],
  ] as Array<[string, () => number, string]>)("%s gives %#", async (_title, start, failure) => {
    const port = start();

    const out = await local("get", port);

    expect(out).toBe(`local refused ${failure}\n`);
  });

  test("a port with no listener gives a network failure", async () => {
    const port = freePort();

    const out = await local("get", port);

    expect(out).toStartWith("local refused Failure.Network");
  });

  test("a TLS 1.1 server is reported as an unsupported version", async () => {
    const { port } = await sServer("self", "-tls1_1", "-cipher", "DEFAULT@SECLEVEL=0", "-www");

    const out = await local("get", port);

    expect(out).toBe("local refused Failure.VersionNotSupported\n");
  });
});

describe("one program", () => {
  const faults = ["UnknownIssuer", "Expired", "NameMismatch"].map(refusal).join("");

  test.each([
    ["localtls outside", "both", faults],
    ["tls.awslc outside", "both-inside-awslc", faults],
  ])("%s: tls.awslc refuses bad servers while a local connection is open", async (_title, mode, inside) => {
    const localPort = await https("self");
    const bad = [await https("self"), await https("expired"), await https("wrong")];

    const out = await local(mode, localPort, certFiles("ca").certFile, ...bad.map(String));

    expect(out).toStartWith(`${inside}local ok`);
    expect(out).toEndWith(mode === "both" ? "TLSv1.3\n" : `TLSv1.3\n${faults}`);
  });

  test("the layer for one local name refuses another name", async () => {
    const port = await https("self");

    const out = await local("guard", port, "example.com");

    expect(out).toStartWith(`guard for ${NAME} refused example.com`);
    expect(out).toContain("NameMismatch");
  });
});

describe("memory", () => {
  test.each([
    ["successful", () => https("self"), `opened=${CONNECTIONS} refused=0`],
    ["refused", async () => plainHttp(), `opened=0 refused=${CONNECTIONS}`],
  ] as Array<[string, () => Promise<number>, string]>)(`stays flat over ${CONNECTIONS} %s connections`, async (title, start, counts) => {
    const port = await start();

    const { samples, last, code } = await residentKilobytes("churn", port, CONNECTIONS);

    console.log(`${title} rss KiB: ${samples.join(" ")}`);
    expect(code).toBe(0);
    expect(last).toContain(counts);
    expect(samples.at(-1)! - samples[1]!).toBeLessThan(RSS_GROWTH_LIMIT_KB);
  });
});

import { join } from "node:path";
import { expiredCertificate } from "./expired.ts";
import { run, scratch } from "./sandbox.ts";

export type CertName = "ca" | "good" | "wrong" | "expired" | "self" | "selfca" | "selfexpired" | "rsa" | "ed25519" | "otherkey" | "mismatched";

export const certFiles = (name: CertName) => ({ certFile: join(scratch, `${name}.pem`), keyFile: join(scratch, `${name}.key`) });

const ec = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes"];
const names = "subjectAltName=DNS:localhost,IP:127.0.0.1";
const notCa = ["-addext", "basicConstraints=critical,CA:FALSE"];

function selfSigned(name: CertName, newKey: string[], extra: string[]): Promise<string> {
  return run(["openssl", "req", "-x509", ...newKey, "-keyout", `${name}.key`, "-out", `${name}.pem`, "-subj", `/CN=${name}`, ...extra]);
}

async function signedByCa(name: CertName, san: string, extra: string[]): Promise<void> {
  await run(["openssl", "req", "-new", ...ec, "-keyout", `${name}.key`, "-out", `${name}.csr`, "-subj", `/CN=${name}`]);
  await Bun.write(join(scratch, `${name}.ext`), `subjectAltName=${san}\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n`);
  await run(["openssl", "x509", "-req", "-in", `${name}.csr`, "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", `${name}.pem`, "-extfile", `${name}.ext`, ...extra]);
}

async function sec1(name: CertName): Promise<Uint8Array> {
  await run(["openssl", "ec", "-in", `${name}.key`, "-outform", "DER", "-out", `${name}.der`]);
  return new Uint8Array(await Bun.file(join(scratch, `${name}.der`)).arrayBuffer());
}

async function keyThatSignsForAnotherCertificate(): Promise<void> {
  const shown = await sec1("self");
  const other = await sec1("otherkey");
  const privateScalar = [7, 39] as const;
  shown.set(other.subarray(...privateScalar), privateScalar[0]);
  const body = Buffer.from(shown).toString("base64").match(/.{1,64}/g)!.join("\n");
  await Bun.write(certFiles("mismatched").keyFile, `-----BEGIN EC PRIVATE KEY-----\n${body}\n-----END EC PRIVATE KEY-----\n`);
  await Bun.write(certFiles("mismatched").certFile, Bun.file(certFiles("self").certFile));
}

export async function makeCertificates(): Promise<void> {
  await selfSigned("ca", ec, ["-days", "30", "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign"]);
  await signedByCa("good", "DNS:localhost,IP:127.0.0.1", ["-days", "20"]);
  await signedByCa("wrong", "DNS:other.invalid", ["-days", "20"]);
  await expiredCertificate("expired", `${names}\nbasicConstraints = CA:FALSE\nextendedKeyUsage = serverAuth\n`, { selfSigned: false, ...certFiles("ca") });
  await selfSigned("self", ec, ["-days", "20", "-addext", names, ...notCa]);
  await selfSigned("selfca", ec, ["-days", "20", "-addext", names]);
  await expiredCertificate("selfexpired", `${names}\nbasicConstraints = critical,CA:FALSE\n`, { selfSigned: true });
  await selfSigned("rsa", ["-newkey", "rsa:2048", "-nodes"], ["-days", "20", "-addext", names, ...notCa]);
  await selfSigned("ed25519", ["-newkey", "ed25519", "-nodes"], ["-days", "20", "-addext", names, ...notCa]);
  await selfSigned("otherkey", ec, ["-days", "20"]);
  await keyThatSignsForAnotherCertificate();
}

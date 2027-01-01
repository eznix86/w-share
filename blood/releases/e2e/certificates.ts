import { join } from "node:path";
import { expiredCertificate } from "../../localtls/e2e/expired.ts";
import { run, scratch } from "../../localtls/e2e/sandbox.ts";

export type CertName = "good" | "wrong" | "expired" | "self";

export const certFile = (name: CertName | "ca") => join(scratch, `${name}.pem`);
export const keyFile = (name: CertName | "ca") => join(scratch, `${name}.key`);

const ec = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes"];
const github = "DNS:github.com,DNS:raw.githubusercontent.com";

async function signedByCa(name: CertName, san: string, validity: string[]): Promise<void> {
  await run(["openssl", "req", "-new", ...ec, "-keyout", `${name}.key`, "-out", `${name}.csr`, "-subj", `/CN=${name}`]);
  await Bun.write(join(scratch, `${name}.ext`), `subjectAltName=${san}\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n`);
  await run(["openssl", "x509", "-req", "-in", `${name}.csr`, "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", `${name}.pem`, "-extfile", `${name}.ext`, ...validity]);
}

export async function makeCertificates(): Promise<void> {
  await run(["openssl", "req", "-x509", ...ec, "-keyout", "ca.key", "-out", "ca.pem", "-subj", "/CN=ca", "-days", "30", "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign"]);
  await signedByCa("good", github, ["-days", "20"]);
  await signedByCa("wrong", "DNS:other.invalid", ["-days", "20"]);
  await expiredCertificate("expired", `subjectAltName=${github}\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n`, { selfSigned: false, certFile: certFile("ca"), keyFile: keyFile("ca") });
  await run(["openssl", "req", "-x509", ...ec, "-keyout", "self.key", "-out", "self.pem", "-subj", "/CN=self", "-days", "20", "-addext", `subjectAltName=${github}`, "-addext", "basicConstraints=critical,CA:FALSE"]);
}

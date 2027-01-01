import { join } from "node:path";
import { run, scratch } from "./sandbox.ts";

const configOf = (name: string) => `[ca]
default_ca = past
[past]
database = ${name}.index
serial = ${name}.serial
new_certs_dir = .
default_md = sha256
policy = names
unique_subject = no
[names]
commonName = supplied
`;

const inJanuary2025 = ["-startdate", "20250101000000Z", "-enddate", "20250201000000Z"];

export type Signer = { selfSigned: true } | { selfSigned: false; certFile: string; keyFile: string };

export async function expiredCertificate(name: string, extensions: string, signer: Signer): Promise<void> {
  const ec = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes"];
  await run(["openssl", "req", "-new", ...ec, "-keyout", `${name}.key`, "-out", `${name}.csr`, "-subj", `/CN=${name}`]);
  await Bun.write(join(scratch, `${name}.cnf`), configOf(name));
  await Bun.write(join(scratch, `${name}.index`), "");
  await Bun.write(join(scratch, `${name}.serial`), "1000\n");
  await Bun.write(join(scratch, `${name}.ext`), extensions);
  const by = signer.selfSigned ? ["-selfsign", "-keyfile", `${name}.key`] : ["-cert", signer.certFile, "-keyfile", signer.keyFile];
  await run(["openssl", "ca", "-batch", "-notext", "-config", `${name}.cnf`, ...by, "-in", `${name}.csr`, "-out", `${name}.pem`, "-extfile", `${name}.ext`, ...inJanuary2025]);
}

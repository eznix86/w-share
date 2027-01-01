import { expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";

const BLOOD = join(import.meta.dir, "..");
const CACHE = process.env.BLOOD_PKG_CACHE ?? join(homedir(), ".cache", "blood");

async function archives(manifest: string): Promise<string[]> {
  const text = await Bun.file(manifest).text();
  return [...text.matchAll(/Archive \{\s*target: "([^"]+)"\s*url: "([^"]+)"\s*sha256: "([^"]+)"/g)].map((found) => found.slice(1).join(" "));
}

async function lockedManifest(name: string): Promise<string> {
  const lock = await Bun.file(join(BLOOD, "package.lock")).text();
  const locked = lock.split("LockedDep {").find((entry) => entry.includes(`name: "${name}"`));
  const hash = /hash: "blake3:([0-9a-f]+)"/.exec(locked!)![1]!;
  return join(CACHE, "v1", "pkgs", hash, "package.blood");
}

test("localtls links the same AWS-LC archives as the locked tls.awslc", async () => {
  const upstream = await archives(await lockedManifest("tls.awslc"));

  const ours = await archives(join(import.meta.dir, "package.blood"));

  expect(upstream.length).toBeGreaterThan(0);
  expect(ours).toEqual(upstream);
});

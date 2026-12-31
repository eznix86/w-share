import { Glob } from "bun";

const includeSlow = process.argv.includes("--slow");
const files = [...new Glob("*.e2e.ts").scanSync(import.meta.dir)]
  .filter((file) => includeSlow || !file.endsWith(".slow.e2e.ts"))
  .sort();

const suite = Bun.spawn(
  [process.execPath, "test", `--parallel=${files.length}`, "--parallel-delay=0", ...files.map((file) => `${import.meta.dir}/${file}`)],
  { stdin: "ignore", stdout: "inherit", stderr: "inherit" },
);

process.exit(await suite.exited);

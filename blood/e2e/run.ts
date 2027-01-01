import { Glob } from "bun";

const includeSlow = process.argv.includes("--slow");
const files = [...new Glob("*.e2e.ts").scanSync(import.meta.dir)]
  .filter((file) => includeSlow || !file.endsWith(".slow.e2e.ts"))
  .sort()
  .map((file) => `${import.meta.dir}/${file}`)
  .concat(`${import.meta.dir}/../prompts/e2e/terminal.e2e.ts`);

const suite = Bun.spawn(
  [process.execPath, "test", `--parallel=${files.length}`, "--parallel-delay=0", ...files],
  { stdin: "ignore", stdout: "inherit", stderr: "inherit" },
);

process.exit(await suite.exited);

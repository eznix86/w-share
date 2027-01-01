import { certFiles, type CertName } from "./certificates.ts";
import { onCleanup, scratch } from "./sandbox.ts";

export type Version = "TLSv1.3" | "TLSv1.2";

export type Served = { port: number; type: (line: string) => void; printed: (text: string) => Promise<void> };

async function serve(command: string[], ready: (line: string) => number | undefined): Promise<Served> {
  const child = Bun.spawn(command, { cwd: scratch, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  onCleanup(() => child.kill());
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let seen = "";
  const more = async () => {
    const { value, done } = await reader.read();
    seen += decoder.decode(value);
    return !done;
  };
  let port: number | undefined;
  while (port === undefined) {
    if (!(await more())) {
      throw new Error(`${command.join(" ")} stopped before it listened: ${seen}`);
    }
    port = seen.split("\n").slice(0, -1).map(ready).find(Boolean);
  }
  let waiting: { text: string; found: () => void } | undefined;
  void (async () => {
    while (await more()) {
      if (waiting && seen.includes(waiting.text)) {
        waiting.found();
      }
    }
  })();
  return {
    port,
    type: (line) => {
      child.stdin.write(`${line}\n`);
      child.stdin.flush();
    },
    printed: (text) =>
      seen.includes(text) ? Promise.resolve() : new Promise((found) => (waiting = { text, found })),
  };
}

export async function https(name: CertName, maxVersion: Version = "TLSv1.3"): Promise<number> {
  const files = certFiles(name);
  const source = `
    const { createServer } = require("node:https");
    const { readFileSync } = require("node:fs");
    const server = createServer({ cert: readFileSync(process.argv[1]), key: readFileSync(process.argv[2]), maxVersion: process.argv[3] }, (req, res) => {
      const parts = [];
      req.on("data", (part) => parts.push(part));
      req.on("end", () => {
        const body = req.method === "POST" ? Buffer.concat(parts) : Buffer.from(req.socket.getProtocol());
        res.writeHead(200, { "content-length": body.length, connection: "close" });
        res.end(body);
      });
    });
    server.listen(0, "127.0.0.1", () => console.log(server.address().port));
  `;
  const served = await serve(["node", "-e", source, files.certFile, files.keyFile, maxVersion], (line) => Number(line));
  return served.port;
}

export function freePort(): number {
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = listener.port;
  listener.stop(true);
  return port;
}

export function sServer(name: CertName, ...options: string[]): Promise<Served> {
  const port = freePort();
  const files = certFiles(name);
  return serve(
    ["openssl", "s_server", "-accept", `127.0.0.1:${port}`, "-cert", files.certFile, "-key", files.keyFile, ...options],
    (line) => (line.startsWith("ACCEPT") ? port : undefined),
  );
}

export type Behaviour = "silent" | "garbage" | "close" | "versionAlert" | "warningThenGarbage";

const versionAlert = [0x15, 0x03, 0x03, 0x00, 0x02, 0x02, 0x46];
const unrecognizedNameWarning = [0x15, 0x03, 0x03, 0x00, 0x02, 0x01, 0x70];
const garbage = [...Buffer.from("not a tls record at all\r\n")];

export function rawServer(behaviour: Behaviour): number {
  const listener = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(socket) {
        switch (behaviour) {
          case "silent":
            return;
          case "garbage":
            socket.write(new Uint8Array(garbage));
            return;
          case "close":
            socket.end();
            return;
          case "versionAlert":
            socket.write(new Uint8Array(versionAlert));
            socket.end();
            return;
          case "warningThenGarbage":
            socket.write(new Uint8Array([...unrecognizedNameWarning, ...garbage]));
            return;
        }
      },
    },
  });
  onCleanup(() => listener.stop(true));
  return listener.port;
}

export function plainHttp(): number {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("plain") });
  onCleanup(() => server.stop(true));
  return server.port!;
}

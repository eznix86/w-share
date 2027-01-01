import { certFiles, type CertName } from "../../localtls/e2e/certificates.ts";
import { onCleanup, scratch } from "../../localtls/e2e/sandbox.ts";

export type Behaviour = "echo" | "slowEcho" | "slowSink" | "deaf" | "refuseEarly" | "hold" | "cutInside" | "endLater" | "greet";
export type Version = "TLSv1.3" | "TLSv1.2";

export type Peer = { port: number; arrived: () => number; ended: () => Promise<void>; gone: (connections: number) => Promise<void> };

const SOURCE = `
  const { readFileSync } = require("node:fs");
  const [certFile, keyFile, version, behaviour, size] = process.argv.slice(1);
  const payload = Buffer.from(Array.from({ length: Number(size) }, (_, i) => 97 + (i % 23)));
  if (payload.length > 0) payload[payload.length - 1] = 33;
  const raws = new Map();
  const onConnection = (socket) => {
    socket.on("error", () => {});
    socket.on("end", () => process.stdout.write("end\\n"));
    socket.on("data", (chunk) => {
      process.stdout.write("data " + chunk.length + "\\n");
      if (behaviour === "slowSink") {
        socket.pause();
        return void setTimeout(() => socket.resume(), 5);
      }
      if (behaviour !== "echo" && behaviour !== "slowEcho") return;
      const more = socket.write(chunk);
      if (chunk.includes(33)) return socket.end();
      if (behaviour === "slowEcho") {
        socket.pause();
        setTimeout(() => socket.resume(), 10);
      } else if (!more) {
        socket.pause();
        socket.once("drain", () => socket.resume());
      }
    });
    if (behaviour === "greet") setImmediate(() => socket.end(payload));
    if (behaviour === "hold") socket.write(payload);
    if (behaviour === "endLater") setTimeout(() => socket.end(payload), 1000);
    if (behaviour === "deaf") socket.pause();
    if (behaviour === "refuseEarly") {
      socket.once("data", () => {
        socket.pause();
        socket.write(payload, () => setTimeout(() => raws.get(socket.remotePort).resetAndDestroy(), 200));
      });
    }
    if (behaviour === "cutInside") {
      socket.write("hello\\n");
      socket.write(payload);
    }
  };
  const server = certFile === ""
    ? require("node:net").createServer(onConnection)
    : require("node:tls").createServer({ cert: readFileSync(certFile), key: readFileSync(keyFile), maxVersion: version }, onConnection);
  server.on("connection", (raw) => {
    raws.set(raw.remotePort, raw);
    raw.on("error", () => {});
    raw.on("close", () => process.stdout.write("gone\\n"));
  });
  server.on("tlsClientError", () => {});
  const cutter = () => require("node:net").createServer((client) => {
    const upstream = require("node:net").connect(server.address().port, "127.0.0.1");
    let room = 4000;
    client.on("error", () => {});
    client.pipe(upstream);
    upstream.on("data", (chunk) => {
      if (chunk.length < room) {
        room -= chunk.length;
        return void client.write(chunk);
      }
      upstream.removeAllListeners("data");
      client.write(chunk.subarray(0, room), () => setTimeout(() => client.destroy(), 100));
    });
  });
  server.listen(0, "127.0.0.1", 200, () => {
    if (behaviour !== "cutInside") return console.log(server.address().port);
    const front = cutter();
    front.listen(0, "127.0.0.1", () => console.log(front.address().port));
  });
`;

export async function peer(cert: CertName | "plain", behaviour: Behaviour, size = 0, version: Version = "TLSv1.3"): Promise<Peer> {
  const files = cert === "plain" ? { certFile: "", keyFile: "" } : certFiles(cert);
  const child = Bun.spawn(["node", "-e", SOURCE, files.certFile, files.keyFile, version, behaviour, String(size)], {
    cwd: scratch,
    stdout: "pipe",
    stderr: "inherit",
  });
  onCleanup(() => child.kill());
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let seen = "";
  while (!seen.includes("\n")) {
    const { value, done } = await reader.read();
    if (done) {
      throw new Error(`the ${behaviour} peer stopped before it listened`);
    }
    seen += decoder.decode(value);
  }
  void (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        return;
      }
      seen += decoder.decode(value);
    }
  })();
  return {
    port: Number(seen.split("\n")[0]),
    arrived: () => [...seen.matchAll(/^data (\d+)$/gm)].reduce((sum, match) => sum + Number(match[1]), 0),
    gone: async (connections) => {
      while ([...seen.matchAll(/^gone$/gm)].length < connections) {
        await Bun.sleep(10);
      }
    },
    ended: async () => {
      while (!seen.includes("\nend\n")) {
        await Bun.sleep(10);
      }
    },
  };
}

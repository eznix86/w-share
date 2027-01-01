import { connect, type Socket } from "node:net";
import { certFiles, type CertName } from "../../localtls/e2e/certificates.ts";
import { onCleanup, scratch } from "../../localtls/e2e/sandbox.ts";

export type Behaviour = "count" | "slow" | "reject" | "deaf" | "echo" | "burst";
export type Version = "TLSv1.3" | "TLSv1.2";
export type Site = { port: number; requests: () => number };

const SOURCE = `
  const { createHash } = require("node:crypto");
  const { readFileSync } = require("node:fs");
  let [certFile, keyFile, version, behaviour] = process.argv.slice(1);
  const answer = (socket, status, body) =>
    socket.write("HTTP/1.1 " + status + "\\r\\nContent-Length: " + body.length + "\\r\\n\\r\\n" + body);
  const frame = (opcode, payload) => {
    const size = payload.length;
    const head = Buffer.alloc(size < 126 ? 2 : size < 65536 ? 4 : 10);
    head[0] = 0x80 | opcode;
    if (size < 126) head[1] = size;
    else if (size < 65536) { head[1] = 126; head.writeUInt16BE(size, 2); }
    else { head[1] = 127; head.writeBigUInt64BE(BigInt(size), 2); }
    return Buffer.concat([head, payload]);
  };
  const echo = (socket, buffer) => {
    for (;;) {
      if (buffer.length < 2) return buffer;
      let size = buffer[1] & 127;
      let at = 2;
      if (size === 126) { if (buffer.length < 4) return buffer; size = buffer.readUInt16BE(2); at = 4; }
      if (size === 127) { if (buffer.length < 10) return buffer; size = Number(buffer.readBigUInt64BE(2)); at = 10; }
      if (buffer.length < at + 4 + size) return buffer;
      const mask = buffer.subarray(at, at + 4);
      const payload = Buffer.from(buffer.subarray(at + 4, at + 4 + size));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      const opcode = buffer[0] & 15;
      socket.write(frame(opcode, payload));
      if (opcode === 8) socket.end();
      buffer = buffer.subarray(at + 4 + size);
    }
  };
  const onConnection = (socket) => {
    socket.on("error", () => {});
    let buffer = Buffer.alloc(0);
    let head;
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (head === undefined) {
        const end = buffer.indexOf("\\r\\n\\r\\n");
        if (end < 0) return;
        head = buffer.subarray(0, end).toString();
        buffer = buffer.subarray(end + 4);
        process.stdout.write("request\\n");
        if (behaviour === "reject") {
          socket.pause();
          answer(socket, "413 Too Large", "");
          return void setTimeout(() => socket.destroy(), 500);
        }
        if (behaviour === "echo" || behaviour === "deaf" || behaviour === "burst") {
          const key = /sec-websocket-key: *(.*)/i.exec(head)[1].trim();
          const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
          socket.write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: " + accept + "\\r\\n\\r\\n");
        }
        if (behaviour === "burst") {
          socket.write(Buffer.concat(Array.from({ length: 20 }, () => frame(2, Buffer.alloc(5000, "b")))));
          behaviour = "echo";
        }
        if (behaviour === "deaf") {
          socket.pause();
          return void socket.write(frame(1, Buffer.from("ab")));
        }
      }
      if (behaviour === "echo") return void (buffer = echo(socket, buffer));
      const wanted = Number(/content-length: *(\\d+)/i.exec(head)?.[1] ?? 0);
      if (buffer.length < wanted) return;
      const right = buffer.every((byte, i) => byte === 97 + (i % 23));
      if (behaviour === "slow") {
        socket.write("HTTP/1.1 200 OK\\r\\nContent-Length: 10\\r\\n\\r\\n");
        let sent = 0;
        const drip = setInterval(() => {
          socket.write("x");
          if (++sent === 10) clearInterval(drip);
        }, 100);
        return;
      }
      answer(socket, right ? "200 OK" : "500 Wrong", "a".repeat(wanted));
    });
  };
  const server = certFile === ""
    ? require("node:net").createServer(onConnection)
    : require("node:tls").createServer({ cert: readFileSync(certFile), key: readFileSync(keyFile), maxVersion: version }, onConnection);
  server.on("tlsClientError", () => {});
  server.listen(0, "127.0.0.1", () => console.log(server.address().port));
`;

export async function site(cert: CertName | "plain", behaviour: Behaviour, version: Version = "TLSv1.3"): Promise<Site> {
  const files = cert === "plain" ? { certFile: "", keyFile: "" } : certFiles(cert);
  const child = Bun.spawn(["node", "-e", SOURCE, files.certFile, files.keyFile, version, behaviour], {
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
      throw new Error(`the ${behaviour} site stopped before it listened`);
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
    requests: () => [...seen.matchAll(/^request$/gm)].length,
  };
}

export function slowStart(target: number, milliseconds: number): number {
  const server = Bun.listen<{ upstream?: Socket; early: Buffer[] }>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(client) {
        client.data = { early: [] };
        setTimeout(() => {
          const upstream = connect(target, "127.0.0.1");
          upstream.on("data", (chunk) => client.write(chunk));
          upstream.on("close", () => client.end());
          upstream.on("error", () => client.end());
          for (const chunk of client.data.early) {
            upstream.write(chunk);
          }
          client.data.upstream = upstream;
        }, milliseconds);
      },
      data(client, chunk) {
        if (client.data.upstream) {
          client.data.upstream.write(chunk);
        } else {
          client.data.early.push(Buffer.from(chunk));
        }
      },
      close(client) {
        client.data.upstream?.destroy();
      },
      error() {},
    },
  });
  onCleanup(() => server.stop(true));
  return server.port;
}

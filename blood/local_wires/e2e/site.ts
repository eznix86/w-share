import { createServer } from "node:net";
import { createHash } from "node:crypto";

const behaviour = process.argv[2];

if (behaviour === "deaf") {
  const server = createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", (head) => {
      const key = /sec-websocket-key: *(.*)/i.exec(head.toString())?.[1]?.trim();
      const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      socket.write(Buffer.concat([Buffer.from([0x81, 5]), Buffer.from("hello")]));
      socket.pause();
    });
  });
  server.listen({ port: 0, host: "127.0.0.1", backlog: 1024 }, () => console.log((server.address() as { port: number }).port));
} else {
  const held: (() => void)[] = [];
  let released = false;
  let witness: { send(text: string): unknown } | undefined;
  process.stdin.on("data", () => {
    released = true;
    for (const release of held.splice(0)) {
      release();
    }
  });
  const server = Bun.serve<{ flood: boolean; timer?: Timer }>({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 120,
    fetch(request, server) {
      const path = new URL(request.url).pathname;
      if (path === "/held") {
        return new Promise<Response>((resolve) => {
          const release = () => resolve(new Response("released"));
          released ? release() : held.push(release);
          witness?.send("taken");
        });
      }
      return server.upgrade(request, { data: { flood: path === "/flood" } }) ? undefined : new Response("no", { status: 404 });
    },
    websocket: {
      open(socket) {
        socket.send("hello");
        if (!socket.data.flood) {
          witness ??= socket;
        }
        if (socket.data.flood) {
          const noise = "n".repeat(65_536);
          socket.data.timer = setInterval(() => {
            while (socket.getBufferedAmount() < 1_000_000) {
              if (socket.send(noise) <= 0) {
                break;
              }
            }
          }, 1);
        }
      },
      message(socket, message) {
        socket.send(message);
      },
      close(socket) {
        clearInterval(socket.data.timer);
      },
    },
  });
  console.log(server.port);
}

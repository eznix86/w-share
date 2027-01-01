import { readFileSync } from "node:fs";
import { connect, createServer as createPlainServer } from "node:net";
import { createServer, type TLSSocket } from "node:tls";
import { onCleanup } from "../../localtls/e2e/sandbox.ts";
import { certFile, keyFile, type CertName } from "./certificates.ts";

export type Request = { host: string; path: string; userAgent: string };

export type Answer = (request: Request, socket: TLSSocket) => void;

export type FakeGitHub = { port: number; requests: Request[]; show: (certificate: CertName) => void };

const identity = (name: CertName) => ({ cert: readFileSync(certFile(name)), key: readFileSync(keyFile(name)) });

const header = (head: string, name: string) => new RegExp(`^${name}: (.*)$`, "im").exec(head)?.[1]?.trim() ?? "";

export function reply(status: number, headers: string[], body = ""): string {
  return `${[`HTTP/1.1 ${status} Answer`, ...headers, "Connection: close"].join("\r\n")}\r\n\r\n${body}`;
}

export const redirect = (location: string) => reply(302, [`Location: ${location}`, "Content-Length: 0"]);

export const whole = (body: string) => reply(200, [`Content-Length: ${Buffer.byteLength(body)}`], body);

export const send = (text: string | Uint8Array): Answer => (_request, socket) => {
  socket.end(text);
};

export async function fakeGitHub(answer: Answer, certificate: CertName = "good"): Promise<FakeGitHub> {
  const requests: Request[] = [];
  const server = createServer(identity(certificate), (socket) => {
    let head = "";
    socket.on("error", () => {});
    socket.on("data", (part) => {
      head += part.toString("latin1");
      if (!head.includes("\r\n\r\n")) {
        return;
      }
      const request = { host: header(head, "Host"), path: head.split(" ")[1]!, userAgent: header(head, "User-Agent") };
      head = "";
      requests.push(request);
      answer(request, socket);
    });
  });
  onCleanup(() => server.close());
  const port = await new Promise<number>((listening) => {
    server.listen(0, "127.0.0.1", () => listening((server.address() as { port: number }).port));
  });
  return { port, requests, show: (next) => server.setSecureContext(identity(next)) };
}

export async function connectProxy(): Promise<{ port: number; asked: string[] }> {
  const asked: string[] = [];
  const server = createPlainServer((client) => {
    client.on("error", () => {});
    client.once("data", (part) => {
      const target = part.toString("latin1").split(" ")[1]!;
      asked.push(target);
      const [host, port] = target.split(":");
      const upstream = connect(Number(port), host, () => {
        client.write("HTTP/1.1 200 Connection established\r\n\r\n");
        client.pipe(upstream).pipe(client);
      });
      upstream.on("error", () => client.destroy());
    });
  });
  onCleanup(() => server.close());
  const port = await new Promise<number>((listening) => {
    server.listen(0, "127.0.0.1", () => listening((server.address() as { port: number }).port));
  });
  return { port, asked };
}

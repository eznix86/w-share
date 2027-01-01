import { z } from "zod";
import { requestMessageSchema, wsProxyOpenMessageSchema } from "../../src/shared/types.ts";
import { Inbox, TOKEN, uniqueName, withDeadline, type ServerUnderTest } from "./harness.ts";

const anyMessageSchema = z.looseObject({ type: z.string() });

export type WireMessage = z.infer<typeof anyMessageSchema>;
export type TunnelRequest = z.infer<typeof requestMessageSchema>;
export type ProxyOpen = z.infer<typeof wsProxyOpenMessageSchema>;

export type TunnelResponseInit = {
  status?: number;
  headers?: Record<string, string>;
  body?: string | Buffer;
  contentLength?: number;
};

let nextClientAddress = 1;

export function distinctClientAddress(): string {
  nextClientAddress += 1;
  return `198.51.100.${nextClientAddress}`;
}

export type TunnelAddress = "distinct" | "loopback" | { ip: string };

function forwardedFor(address: TunnelAddress): Record<string, string> {
  if (address === "loopback") {
    return {};
  }

  return { "x-forwarded-for": address === "distinct" ? distinctClientAddress() : address.ip };
}

export class FakeTunnel {
  private readonly inbox = new Inbox<WireMessage>();
  readonly closed: Promise<void>;

  private constructor(private readonly socket: WebSocket) {
    this.closed = new Promise((resolve) => socket.addEventListener("close", () => resolve()));
    socket.addEventListener("message", (event) => {
      this.inbox.push(anyMessageSchema.parse(JSON.parse(String(event.data))));
    });
  }

  static async open(server: ServerUnderTest, options: { address?: TunnelAddress } = {}): Promise<FakeTunnel> {
    const address = options.address ?? "distinct";
    const socket = new WebSocket(`${server.wsUrl}/ws`, {
      headers: forwardedFor(address),
    });
    const tunnel = new FakeTunnel(socket);
    const opened = new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve());
      socket.addEventListener("error", () => reject(new Error("The tunnel socket failed to open")));
    });

    await withDeadline(opened, "the tunnel socket to open");
    return tunnel;
  }

  static async register(
    server: ServerUnderTest,
    options: { name?: string; basicAuth?: { username: string; password: string } } = {},
  ): Promise<{ tunnel: FakeTunnel; name: string; host: string }> {
    const tunnel = await FakeTunnel.open(server);
    const name = options.name ?? uniqueName("fake");

    tunnel.send({ type: "register", token: TOKEN, subdomain: name, basicAuth: options.basicAuth });
    await tunnel.expect("registered");

    return { tunnel, name, host: server.hostOf(name) };
  }

  send(message: Record<string, unknown>): void {
    this.socket.send(JSON.stringify(message));
  }

  sendRaw(data: string | Buffer): void {
    this.socket.send(data);
  }

  next(): Promise<WireMessage> {
    return this.inbox.take("any tunnel message");
  }

  expect(type: string): Promise<WireMessage> {
    return this.inbox.take(`a "${type}" message`, (message) => message.type === type);
  }

  async nextRequest(path?: string): Promise<TunnelRequest> {
    const message = await this.inbox.take(
      `a request for ${path ?? "any path"}`,
      (candidate) => candidate.type === "request" && (path === undefined || candidate.path === path),
    );

    return requestMessageSchema.parse(message);
  }

  async nextProxyOpen(): Promise<ProxyOpen> {
    return wsProxyOpenMessageSchema.parse(await this.expect("ws-proxy-open"));
  }

  respond(request: { id: string }, init: TunnelResponseInit = {}): void {
    this.send({
      type: "response",
      id: request.id,
      status: init.status ?? 200,
      headers: init.headers ?? {},
      bodyBase64: init.body === undefined ? undefined : Buffer.from(init.body).toString("base64"),
      contentLength: init.contentLength,
    });
  }

  async settle(): Promise<void> {
    this.send({ type: "ping" });
    await this.expect("pong");
  }

  received(type: string): WireMessage[] {
    return this.inbox.pending().filter((message) => message.type === type);
  }

  async close(): Promise<void> {
    this.socket.close();
    await withDeadline(this.closed, "the tunnel socket to close");
  }
}

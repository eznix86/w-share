import { Inbox, withDeadline, type ServerUnderTest } from "./harness.ts";

export type BrowserEvent =
  | { kind: "text"; text: string }
  | { kind: "binary"; bytes: Buffer }
  | { kind: "close"; code: number; reason: string };

export class Browser {
  private readonly events = new Inbox<BrowserEvent>();

  private constructor(readonly socket: WebSocket) {
    socket.binaryType = "arraybuffer";
    socket.addEventListener("message", (event) => {
      this.events.push(
        typeof event.data === "string"
          ? { kind: "text", text: event.data }
          : { kind: "binary", bytes: Buffer.from(new Uint8Array(event.data)) },
      );
    });
    socket.addEventListener("close", (event) => this.events.push({ kind: "close", code: event.code, reason: event.reason }));
  }

  static async open(
    server: ServerUnderTest,
    options: { host: string; path: string; protocols?: string[] },
  ): Promise<Browser> {
    const socket = new WebSocket(`${server.wsUrl}${options.path}`, {
      headers: { host: options.host },
      protocols: options.protocols ?? [],
    });
    const browser = new Browser(socket);
    const opened = new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve());
      socket.addEventListener("error", () => reject(new Error("The browser socket failed to open")));
    });

    await withDeadline(opened, "the browser socket to open");
    return browser;
  }

  next(): Promise<BrowserEvent> {
    return this.events.take("a browser socket event");
  }
}

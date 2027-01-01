import { createConnection, type Socket } from "node:net";
import { WAIT_MS, withDeadline } from "./harness.ts";

export type RawResponse = {
  status: number;
  statusLine: string;
  headers: [string, string][];
  body: Buffer;
};

export type ParseResult<T> = { kind: "done"; value: T; consumed: number } | { kind: "more" };

export class RawConnection {
  private buffered = Buffer.alloc(0);
  private ended = false;
  private wake = () => {};
  readonly closed: Promise<void>;

  private constructor(private readonly socket: Socket) {
    this.closed = new Promise((resolve) => {
      socket.once("close", () => {
        this.ended = true;
        this.wake();
        resolve();
      });
    });
    socket.on("data", (chunk: Buffer) => {
      this.buffered = Buffer.concat([this.buffered, chunk]);
      this.wake();
    });
    socket.on("error", () => socket.destroy());
  }

  static async open(port: number, address = "127.0.0.1"): Promise<RawConnection> {
    const socket = createConnection({ port, host: address });
    const connected = new Promise<void>((resolve, reject) => {
      socket.once("connect", () => resolve());
      socket.once("error", reject);
    });
    const connection = new RawConnection(socket);

    await withDeadline(connected, "a TCP connection");
    return connection;
  }

  write(data: string | Buffer): void {
    this.socket.write(typeof data === "string" ? Buffer.from(data, "latin1") : data);
  }

  async read<T>(parse: (buffered: Buffer, ended: boolean) => ParseResult<T>, what: string, ms = WAIT_MS): Promise<T> {
    const parsed = new Promise<T>((resolve, reject) => {
      this.wake = () => {
        const result = parse(this.buffered, this.ended);

        if (result.kind === "done") {
          this.buffered = this.buffered.subarray(result.consumed);
          this.wake = () => {};
          resolve(result.value);
        } else if (this.ended) {
          reject(new Error(`Connection closed while waiting for ${what}: ${this.buffered.toString("latin1").slice(0, 300)}`));
        }
      };
      this.wake();
    });

    return withDeadline(parsed, what, ms);
  }

  async readResponse(options: { method?: string; ms?: number } = {}): Promise<RawResponse> {
    return this.read((buffered, ended) => parseResponse(buffered, ended, options.method ?? "GET"), "an HTTP response", options.ms);
  }

  async readUntilClosed(): Promise<Buffer> {
    await withDeadline(this.closed, "the server to close the connection");
    return this.buffered;
  }

  end(): void {
    this.socket.end();
  }

  destroy(): void {
    this.socket.destroy();
  }
}

export function requestText(options: {
  method?: string;
  path?: string;
  host: string;
  headers?: string[];
  body?: string;
}): string {
  const lines = [`${options.method ?? "GET"} ${options.path ?? "/"} HTTP/1.1`, `Host: ${options.host}`, ...(options.headers ?? [])];

  return `${lines.join("\r\n")}\r\n\r\n${options.body ?? ""}`;
}

export function headerValues(response: { headers: [string, string][] }, name: string): string[] {
  return response.headers.filter(([key]) => key.toLowerCase() === name).map(([, value]) => value);
}

function parseResponse(buffered: Buffer, ended: boolean, method: string): ParseResult<RawResponse> {
  const split = buffered.indexOf("\r\n\r\n");

  if (split === -1) {
    return { kind: "more" };
  }

  const [statusLine = "", ...lines] = buffered.subarray(0, split).toString("latin1").split("\r\n");
  const headers = lines.map((line): [string, string] => {
    const colon = line.indexOf(":");

    return [line.slice(0, colon), line.slice(colon + 1).trim()];
  });
  const status = Number(statusLine.split(" ")[1]);
  const head = { status, statusLine, headers };
  const start = split + 4;
  const done = (body: Buffer, consumed: number) => ({ kind: "done" as const, value: { ...head, body }, consumed });

  if (method === "HEAD" || status === 204 || status === 304 || status === 101) {
    return done(Buffer.alloc(0), start);
  }

  if (headerValues(head, "transfer-encoding").some((value) => value.toLowerCase() === "chunked")) {
    return parseChunks(buffered, start, done);
  }

  const [length] = headerValues(head, "content-length");

  if (length !== undefined) {
    const end = start + Number(length);

    return buffered.length >= end ? done(buffered.subarray(start, end), end) : { kind: "more" };
  }

  return ended ? done(buffered.subarray(start), buffered.length) : { kind: "more" };
}

function parseChunks(
  buffered: Buffer,
  start: number,
  done: (body: Buffer, consumed: number) => ParseResult<RawResponse>,
): ParseResult<RawResponse> {
  const chunks: Buffer[] = [];
  let offset = start;

  while (true) {
    const lineEnd = buffered.indexOf("\r\n", offset);

    if (lineEnd === -1) {
      return { kind: "more" };
    }

    const size = Number.parseInt(buffered.subarray(offset, lineEnd).toString("latin1"), 16);
    const next = lineEnd + 2 + size + 2;

    if (buffered.length < next) {
      return { kind: "more" };
    }

    if (size === 0) {
      return done(Buffer.concat(chunks), next);
    }

    chunks.push(buffered.subarray(lineEnd + 2, lineEnd + 2 + size));
    offset = next;
  }
}

export async function exchange(port: number, request: string, options: { method?: string } = {}): Promise<RawResponse> {
  const connection = await RawConnection.open(port);

  try {
    connection.write(request);
    return await connection.readResponse(options);
  } finally {
    connection.destroy();
  }
}

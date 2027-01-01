export const SAMPLE_REPLY = "hello from upstream";

export type Upstream = {
  port: number;
  stop: () => void;
};

export function digest(bytes: ArrayBuffer | Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

export function patternedBytes(length: number): Uint8Array {
  return new Uint8Array(length).map((_, index) => index % 251);
}

export function startHttpUpstream(handle: (request: Request) => Response | Promise<Response>): Upstream {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handle });

  return { port: boundPort(server), stop: () => void server.stop(true) };
}

export function boundPort(server: { port?: number | undefined }): number {
  if (server.port === undefined) {
    throw new Error("The upstream is not listening on a port");
  }

  return server.port;
}

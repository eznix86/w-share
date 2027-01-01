import { randomBytes } from "node:crypto";
import { RawConnection, requestText, type ParseResult, type RawResponse } from "./raw-http.ts";

export const OPCODE = { continuation: 0x0, text: 0x1, binary: 0x2, close: 0x8, ping: 0x9, pong: 0xa } as const;

export type Frame = { opcode: number; payload: Buffer };

export type FrameOptions = {
  opcode: number;
  payload?: Buffer;
  fin?: boolean;
  reservedBits?: number;
  masked?: boolean;
  declaredLength?: bigint;
};

export function encodeFrame(options: FrameOptions): Buffer {
  const payload = options.payload ?? Buffer.alloc(0);
  const masked = options.masked ?? true;
  const first = ((options.fin ?? true) ? 0x80 : 0) | ((options.reservedBits ?? 0) << 4) | options.opcode;
  const maskBit = masked ? 0x80 : 0;
  const length = options.declaredLength ?? BigInt(payload.length);
  let header: Buffer;

  if (options.declaredLength !== undefined || length > 0xffffn) {
    header = Buffer.alloc(10);
    header[1] = maskBit | 127;
    header.writeBigUInt64BE(length, 2);
  } else if (length > 125n) {
    header = Buffer.alloc(4);
    header[1] = maskBit | 126;
    header.writeUInt16BE(Number(length), 2);
  } else {
    header = Buffer.from([0, maskBit | Number(length)]);
  }

  header[0] = first;

  if (!masked) {
    return Buffer.concat([header, payload]);
  }

  const mask = randomBytes(4);

  return Buffer.concat([header, mask, payload.map((byte, index) => byte ^ mask.readUInt8(index % 4))]);
}

function parseFrame(buffered: Buffer): ParseResult<Frame> {
  if (buffered.length < 2) {
    return { kind: "more" };
  }

  const short = buffered.readUInt8(1) & 0x7f;
  const start = short === 126 ? 4 : short === 127 ? 10 : 2;

  if (buffered.length < start) {
    return { kind: "more" };
  }

  const length = short === 126 ? buffered.readUInt16BE(2) : short === 127 ? Number(buffered.readBigUInt64BE(2)) : short;

  if (buffered.length < start + length) {
    return { kind: "more" };
  }

  return {
    kind: "done",
    value: { opcode: buffered.readUInt8(0) & 0x0f, payload: buffered.subarray(start, start + length) },
    consumed: start + length,
  };
}

export async function requestUpgrade(
  port: number,
  options: { host: string; path: string; headers?: string[]; address?: string },
): Promise<{ connection: RawConnection; response: RawResponse }> {
  const connection = await RawConnection.open(port, options.address);

  connection.write(
    requestText({
      host: options.host,
      path: options.path,
      headers: [
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`,
        "Sec-WebSocket-Version: 13",
        ...(options.headers ?? []),
      ],
    }),
  );

  return { connection, response: await connection.readResponse() };
}

export function readFrame(connection: RawConnection): Promise<Frame> {
  return connection.read(parseFrame, "a WebSocket frame");
}

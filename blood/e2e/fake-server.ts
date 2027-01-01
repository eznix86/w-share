import { createHash } from "node:crypto";
import { createServer, type Socket } from "node:net";
import { Inbox } from "./harness.ts";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const TEXT = 0x1;
const CLOSE = 0x8;
const HEAD_END = "\r\n\r\n";

export type Message = { type: string; [field: string]: unknown };

export type Tunnel = {
  socket: Socket;
  messages: Inbox<Message>;
  closes: Inbox<{ code: number | undefined }>;
  send: (...messages: Message[]) => void;
  sendAndClose: (...messages: Message[]) => void;
};

export type FakeServer = {
  url: string;
  tunnels: Inbox<Tunnel>;
  stop: () => void;
};

function frame(opcode: number, payload: Buffer): Buffer {
  const short = payload.length < 126 ? payload.length : payload.length <= 0xffff ? 126 : 127;
  const header = Buffer.alloc(short === 126 ? 4 : short === 127 ? 10 : 2);

  header[0] = 0x80 | opcode;
  header[1] = short;

  if (short === 126) {
    header.writeUInt16BE(payload.length, 2);
  } else if (short === 127) {
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }

  return Buffer.concat([header, payload]);
}

const textFrame = (message: Message) => frame(TEXT, Buffer.from(JSON.stringify(message)));

const closeFrame = () => frame(CLOSE, Buffer.from([0x03, 0xe8]));

function serve(socket: Socket, tunnels: Inbox<Tunnel>, answersClose: boolean): void {
  const messages = new Inbox<Message>();
  const closes = new Inbox<{ code: number | undefined }>();
  let buffered = Buffer.alloc(0);
  let upgraded = false;

  const tunnel: Tunnel = {
    socket,
    messages,
    closes,
    send: (...sent) => void socket.write(Buffer.concat(sent.map(textFrame))),
    sendAndClose: (...sent) => void socket.end(Buffer.concat([...sent.map(textFrame), closeFrame()])),
  };

  const upgrade = (): boolean => {
    const end = buffered.indexOf(HEAD_END);

    if (end === -1) {
      return false;
    }

    const key = /sec-websocket-key: *([^\r\n]*)/i.exec(buffered.subarray(0, end).toString())![1]!.trim();
    const accept = createHash("sha1").update(key + GUID).digest("base64");

    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}${HEAD_END}`);
    buffered = buffered.subarray(end + HEAD_END.length);
    tunnels.push(tunnel);

    return true;
  };

  const readFrame = (): boolean => {
    if (buffered.length < 2) {
      return false;
    }

    const short = buffered[1]! & 0x7f;
    const start = short === 126 ? 4 : short === 127 ? 10 : 2;

    if (buffered.length < start) {
      return false;
    }

    const length = short === 126 ? buffered.readUInt16BE(2) : short === 127 ? Number(buffered.readBigUInt64BE(2)) : short;
    const total = start + 4 + length;

    if (buffered.length < total) {
      return false;
    }

    const mask = buffered.subarray(start, start + 4);
    const payload = Buffer.from(buffered.subarray(start + 4, total));

    for (let index = 0; index < payload.length; index += 1) {
      payload[index] = payload[index]! ^ mask[index % 4]!;
    }

    const opcode = buffered[0]! & 0x0f;
    buffered = buffered.subarray(total);

    if (opcode === TEXT) {
      messages.push(JSON.parse(payload.toString()) as Message);
    } else if (opcode === CLOSE) {
      closes.push({ code: payload.length >= 2 ? payload.readUInt16BE(0) : undefined });

      if (answersClose) {
        socket.end(closeFrame());
      }
    }

    return true;
  };

  socket.on("error", () => socket.destroy());
  socket.on("data", (bytes: Buffer) => {
    buffered = Buffer.concat([buffered, bytes]);

    if (!upgraded) {
      upgraded = upgrade();
    }

    while (upgraded && readFrame()) {}
  });
}

export async function startFakeServer(options: { answersClose?: boolean } = {}): Promise<FakeServer> {
  const tunnels = new Inbox<Tunnel>();
  const sockets = new Set<Socket>();
  const listener = createServer((socket) => {
    sockets.add(socket);
    serve(socket, tunnels, options.answersClose ?? true);
  });

  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));

  const { port } = listener.address() as { port: number };

  return {
    url: `http://127.0.0.1:${port}`,
    tunnels,
    stop: () => {
      for (const socket of sockets) {
        socket.destroy();
      }

      listener.close();
    },
  };
}

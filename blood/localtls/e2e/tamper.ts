import { connect, createServer, type AddressInfo } from "node:net";
import { onCleanup } from "./sandbox.ts";

const HEADER = 5;
const APPLICATION_DATA = 0x17;
const LONGER_THAN_ANY_HANDSHAKE_RECORD = 10_000;

export function flipOneCiphertextByte(upstream: number): Promise<number> {
  const server = createServer((client) => {
    const origin = connect(upstream, "127.0.0.1");
    let pending = Buffer.alloc(0);
    let flipped = false;
    origin.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= HEADER && pending.length >= HEADER + pending.readUInt16BE(3)) {
        const length = pending.readUInt16BE(3);
        const record = Buffer.from(pending.subarray(0, HEADER + length));
        pending = pending.subarray(HEADER + length);
        if (!flipped && record[0] === APPLICATION_DATA && length > LONGER_THAN_ANY_HANDSHAKE_RECORD) {
          record[record.length - 1]! ^= 1;
          flipped = true;
        }
        client.write(record);
      }
    });
    client.pipe(origin);
    origin.on("end", () => client.end());
    origin.on("error", () => client.destroy());
    client.on("error", () => origin.destroy());
  });
  onCleanup(() => server.close());
  return new Promise((listening) => server.listen(0, "127.0.0.1", () => listening((server.address() as AddressInfo).port)));
}

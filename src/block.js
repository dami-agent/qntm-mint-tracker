import { createHash } from "node:crypto";

function sha256d(buf) {
  return createHash("sha256").update(createHash("sha256").update(buf).digest()).digest();
}

function readVarint(buf, offset) {
  const first = buf[offset];
  if (first < 0xfd) return [first, offset + 1];
  if (first === 0xfd) return [buf.readUInt16LE(offset + 1), offset + 3];
  if (first === 0xfe) return [buf.readUInt32LE(offset + 1), offset + 5];
  const big = buf.readBigUInt64LE(offset + 1);
  if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("varint too large");
  return [Number(big), offset + 9];
}

export function parseTx(buf, offset = 0) {
  const start = offset;
  if (offset + 4 > buf.length) throw new Error("truncated tx version");
  const version = buf.readInt32LE(offset);
  offset += 4;
  let segwit = false;
  if (buf[offset] === 0x00 && buf[offset + 1] === 0x01) {
    segwit = true;
    offset += 2;
  }
  const vinStart = offset;
  const vinHead = readVarint(buf, offset);
  const vinCount = vinHead[0];
  offset = vinHead[1];
  const vin = [];
  for (let i = 0; i < vinCount; i++) {
    const prev = Buffer.from(buf.subarray(offset, offset + 32));
    offset += 32;
    const prevout = buf.readUInt32LE(offset);
    offset += 4;
    const scriptLenInfo = readVarint(buf, offset);
    offset = scriptLenInfo[1] + scriptLenInfo[0];
    const sequence = buf.readUInt32LE(offset);
    offset += 4;
    vin.push({
      txid: Buffer.from(prev).reverse().toString("hex"),
      vout: prevout,
      sequence,
      witness: [],
      is_coinbase: prev.every((byte) => byte === 0) && prevout === 0xffffffff,
    });
  }
  const vinEnd = offset;
  const voutHead = readVarint(buf, offset);
  const voutCount = voutHead[0];
  offset = voutHead[1];
  const vout = [];
  for (let i = 0; i < voutCount; i++) {
    const value = Number(buf.readBigUInt64LE(offset));
    offset += 8;
    const scriptLenInfo = readVarint(buf, offset);
    offset = scriptLenInfo[1];
    const script = Buffer.from(buf.subarray(offset, offset + scriptLenInfo[0]));
    offset += scriptLenInfo[0];
    vout.push({ value, scriptpubkey: script.toString("hex"), script });
  }
  const voutEnd = offset;
  if (segwit) {
    for (let i = 0; i < vinCount; i++) {
      const stackInfo = readVarint(buf, offset);
      offset = stackInfo[1];
      const witness = [];
      for (let s = 0; s < stackInfo[0]; s++) {
        const itemInfo = readVarint(buf, offset);
        offset = itemInfo[1];
        witness.push(Buffer.from(buf.subarray(offset, offset + itemInfo[0])));
        offset += itemInfo[0];
      }
      vin[i].witness = witness;
    }
  }
  if (offset + 4 > buf.length) throw new Error("truncated locktime");
  const locktime = buf.readUInt32LE(offset);
  offset += 4;
  const legacy = Buffer.concat([
    buf.subarray(start, start + 4),
    buf.subarray(vinStart, vinEnd),
    buf.subarray(vinEnd, voutEnd),
    buf.subarray(offset - 4, offset),
  ]);
  const txid = sha256d(legacy).reverse().toString("hex");
  return {
    tx: { txid, version, locktime, vin, vout, segwit },
    offset,
  };
}

export function parseBlock(buf) {
  if (buf.length < 80) throw new Error("truncated block");
  const time = buf.readUInt32LE(68);
  let [count, offset] = readVarint(buf, 80);
  const txs = [];
  for (let i = 0; i < count; i++) {
    const parsed = parseTx(buf, offset);
    txs.push(parsed.tx);
    offset = parsed.offset;
  }
  return { time, txs };
}

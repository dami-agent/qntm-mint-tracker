export function parseScript(buf) {
  const out = [];
  let i = 0;
  while (i < buf.length) {
    const op = buf[i++];
    if (op === 0x00) {
      out.push({ kind: "push", data: Buffer.alloc(0) });
      continue;
    }
    if (op >= 0x01 && op <= 0x4b) {
      out.push({ kind: "push", data: Buffer.from(buf.subarray(i, i + op)) });
      i += op;
      continue;
    }
    if (op === 0x4c) {
      const n = buf[i];
      i += 1;
      out.push({ kind: "push", data: Buffer.from(buf.subarray(i, i + n)) });
      i += n;
      continue;
    }
    if (op === 0x4d) {
      const n = buf.readUInt16LE(i);
      i += 2;
      out.push({ kind: "push", data: Buffer.from(buf.subarray(i, i + n)) });
      i += n;
      continue;
    }
    if (op === 0x4e) {
      const n = buf.readUInt32LE(i);
      i += 4;
      out.push({ kind: "push", data: Buffer.from(buf.subarray(i, i + n)) });
      i += n;
      continue;
    }
    if (op === 0x4f) {
      out.push({ kind: "push", data: Buffer.from([0x81]) });
      continue;
    }
    if (op >= 0x51 && op <= 0x60) {
      out.push({ kind: "push", data: Buffer.from([op - 0x50]) });
      continue;
    }
    if (op === 0x63) {
      out.push({ kind: "op", name: "OP_IF" });
      continue;
    }
    if (op === 0x68) {
      out.push({ kind: "op", name: "OP_ENDIF" });
      continue;
    }
    out.push({ kind: "op", name: "OTHER", code: op });
  }
  return out;
}

function isControlBlock(buf) {
  if (!buf || buf.length < 33) return false;
  if ((buf[0] & 0xfe) !== 0xc0) return false;
  return (buf.length - 1) % 32 === 0;
}

export function tapscriptFromWitness(witness) {
  if (!witness || witness.length < 2) return null;
  const items = witness.map((item) => (Buffer.isBuffer(item) ? item : Buffer.from(item, "hex")));
  let end = items.length - 1;
  if (items[end].length > 0 && items[end][0] === 0x50 && items.length >= 3) end -= 1;
  if (!isControlBlock(items[end])) return null;
  return items[end - 1];
}

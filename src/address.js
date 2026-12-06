import { createHash } from "node:crypto";

const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BECH32M = 0x2bc830a3;

function sha256d(buf) {
  return createHash("sha256").update(createHash("sha256").update(buf).digest()).digest();
}

function polymod(values) {
  const gen = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const value of values) {
    const top = chk >> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ value;
    for (let i = 0; i < 5; i++) if ((top >> i) & 1) chk ^= gen[i];
  }
  return chk;
}

function hrpExpand(hrp) {
  const out = [];
  for (const char of hrp) out.push(char.charCodeAt(0) >> 5);
  out.push(0);
  for (const char of hrp) out.push(char.charCodeAt(0) & 31);
  return out;
}

function convertBits(data, from, to, pad) {
  let acc = 0;
  let bits = 0;
  const ret = [];
  const maxv = (1 << to) - 1;
  const maxAcc = (1 << (from + to - 1)) - 1;
  for (const value of data) {
    if (value < 0 || value >> from) return null;
    acc = ((acc << from) | value) & maxAcc;
    bits += from;
    while (bits >= to) {
      bits -= to;
      ret.push((acc >> bits) & maxv);
    }
  }
  if (pad) {
    if (bits) ret.push((acc << (to - bits)) & maxv);
  } else if (bits >= from || ((acc << (to - bits)) & maxv)) {
    return null;
  }
  return ret;
}

function decodeBech32(addr) {
  if (addr !== addr.toLowerCase() && addr !== addr.toUpperCase()) return null;
  const lower = addr.toLowerCase();
  const pos = lower.lastIndexOf("1");
  if (pos < 1 || pos + 7 > lower.length || lower.length > 90) return null;
  const hrp = lower.slice(0, pos);
  if (hrp !== "bc") return null;
  const data = [];
  for (const char of lower.slice(pos + 1)) {
    const value = CHARSET.indexOf(char);
    if (value === -1) return null;
    data.push(value);
  }
  if (data.length < 7) return null;
  const version = data[0];
  if (version < 0 || version > 16) return null;
  const bech32m = version !== 0;
  const pm = polymod(hrpExpand(hrp).concat(data));
  if (pm !== (bech32m ? BECH32M : 1)) return null;
  const program = convertBits(data.slice(1, -6), 5, 8, false);
  if (!program) return null;
  if (version === 0 && program.length !== 20 && program.length !== 32) return null;
  if (version === 1 && program.length !== 32) return null;
  if (version > 1 && (program.length < 2 || program.length > 40)) return null;
  return lower;
}

function decodeBase58(str) {
  let n = 0n;
  for (const char of str) {
    const value = BASE58.indexOf(char);
    if (value < 0) return null;
    n = n * 58n + BigInt(value);
  }
  let hex = n.toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  let buf = hex === "00" && str[0] === "1" ? Buffer.alloc(0) : Buffer.from(hex || "", "hex");
  let zeros = 0;
  for (const char of str) {
    if (char === "1") zeros += 1;
    else break;
  }
  if (zeros) buf = Buffer.concat([Buffer.alloc(zeros), buf]);
  return buf;
}

function decodeBase58Address(addr) {
  if (!/^[1-9A-HJ-NP-Za-km-z]+$/.test(addr)) return null;
  const buf = decodeBase58(addr);
  if (!buf || buf.length !== 25) return null;
  const payload = buf.subarray(0, 21);
  const check = buf.subarray(21);
  if (!sha256d(payload).subarray(0, 4).equals(check)) return null;
  if (payload[0] !== 0x00 && payload[0] !== 0x05) return null;
  return addr;
}

export function normalizeBtcAddress(input) {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > 90) return null;
  if (/^bc1/i.test(trimmed)) return decodeBech32(trimmed);
  if (/^[13]/.test(trimmed)) return decodeBase58Address(trimmed);
  return null;
}

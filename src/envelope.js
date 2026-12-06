import { parseScript } from "./script.js";

const ORD = Buffer.from("ord");

function decodePointer(buf) {
  if (!buf) return null;
  for (let i = 8; i < buf.length; i++) if (buf[i] !== 0) return null;
  let value = 0n;
  const len = Math.min(8, buf.length);
  for (let i = 0; i < len; i++) value |= BigInt(buf[i]) << BigInt(8 * i);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(value);
}

function payloadOf(pushes) {
  let bodyIndex = null;
  for (let i = 0; i < pushes.length; i += 2) {
    if (pushes[i].length === 0) {
      bodyIndex = i;
      break;
    }
  }
  const fieldEnd = bodyIndex == null ? pushes.length : bodyIndex;
  const fields = new Map();
  for (let i = 0; i + 1 < fieldEnd; i += 2) {
    const key = pushes[i].toString("hex");
    if (!fields.has(key)) fields.set(key, []);
    fields.get(key).push(pushes[i + 1]);
  }
  const body = bodyIndex == null ? null : Buffer.concat(pushes.slice(bodyIndex + 1));
  return {
    pointer: decodePointer(fields.get("02")?.[0] ?? null),
    contentType: fields.get("01")?.[0]?.toString("utf8") ?? null,
    body,
  };
}

function readEnvelope(ops, start) {
  let j = start;
  if (ops[j]?.name !== "OP_IF") return { next: start, env: null };
  j += 1;
  const protocol = ops[j];
  if (!(protocol?.kind === "push" && protocol.data.equals(ORD))) return { next: j, env: null };
  j += 1;
  const pushes = [];
  while (j < ops.length) {
    const op = ops[j++];
    if (op.name === "OP_ENDIF") return { next: j, env: payloadOf(pushes) };
    if (op.kind === "push") {
      pushes.push(op.data);
      continue;
    }
    return { next: j, env: null };
  }
  return { next: j, env: null };
}

export function envelopesFromScript(script) {
  const ops = parseScript(script);
  const envelopes = [];
  let i = 0;
  while (i < ops.length) {
    const op = ops[i];
    if (op.kind === "push" && op.data.length === 0) {
      const parsed = readEnvelope(ops, i + 1);
      if (parsed.env) envelopes.push(parsed.env);
      i = parsed.env ? parsed.next : i + 1;
      continue;
    }
    i += 1;
  }
  return envelopes;
}

export function bodyText(body) {
  if (!body || body.length === 0) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    return null;
  }
}

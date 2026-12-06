import { PROTOCOL } from "./protocol.js";

// Official totals count one JSON object only: p=qbrc-20, op=mint, tick=qntm.
// Concatenated objects and a leading "json" prefix are excluded, matching the baseline.
export function classifyContent(text) {
  if (typeof text !== "string") return { kind: "ignore" };
  const stripped = text.replace(/^\uFEFF/, "");
  const trimmed = stripped.trim();
  const looksLikeMint = /qbrc-20/.test(stripped) && /"tick"\s*:\s*"qntm"/.test(stripped) && /"op"\s*:\s*"mint"/.test(stripped);

  if (/^\s*json\b/i.test(stripped)) {
    return looksLikeMint
      ? { kind: "excluded", reason: "正文以 json 前缀开头，不是单独的 JSON 对象" }
      : { kind: "ignore" };
  }

  if (!trimmed.startsWith("{")) {
    return looksLikeMint
      ? { kind: "excluded", reason: "不是单独的 JSON 对象" }
      : { kind: "ignore" };
  }

  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return looksLikeMint
      ? { kind: "excluded", reason: "无法解析为单个 JSON 对象（可能是多段 JSON 拼在一起）" }
      : { kind: "ignore" };
  }

  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return { kind: "ignore" };
  if (obj.p !== PROTOCOL.p || obj.op !== PROTOCOL.op || obj.tick !== PROTOCOL.tick) return { kind: "ignore" };

  if (typeof obj.amt !== "string" || !/^(0|[1-9]\d*)$/.test(obj.amt)) {
    return { kind: "excluded", reason: "amt 不是十进制整数字符串" };
  }
  const amt = Number(obj.amt);
  if (!Number.isSafeInteger(amt) || amt <= 0) {
    return { kind: "excluded", reason: "amt 必须为正整数" };
  }
  if (amt > PROTOCOL.lim) {
    return { kind: "excluded", reason: `amt 超过单次上限 lim ${PROTOCOL.lim}` };
  }
  return { kind: "mint", amt };
}

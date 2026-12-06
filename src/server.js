import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { PROTOCOL } from "./protocol.js";
import { normalizeBtcAddress } from "./address.js";
import { openLedger } from "./indexer.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const PUBLIC = path.join(ROOT, "public");
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || "127.0.0.1";

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
};

const hits = new Map();

function allowLookup(ip) {
  const now = Date.now();
  const bucket = hits.get(ip) || [];
  const recent = bucket.filter((time) => now - time < 60_000);
  if (recent.length >= 40) {
    hits.set(ip, recent);
    return false;
  }
  recent.push(now);
  hits.set(ip, recent);
  return true;
}

function send(res, status, body, type = "application/json; charset=utf-8") {
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, {
    "content-type": type,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(payload);
}

async function sendFile(res, file) {
  const data = await stat(file);
  if (!data.isFile()) {
    send(res, 404, { error: "not found" });
    return;
  }
  const ext = path.extname(file);
  res.writeHead(200, {
    "content-type": TYPES[ext] || "application/octet-stream",
    "cache-control": ext === ".html" ? "no-store" : "public, max-age=60",
  });
  createReadStream(file).pipe(res);
}

const ledger = await openLedger();

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    if (req.method !== "GET") {
      send(res, 405, { error: "只读" });
      return;
    }
    if (url.pathname === "/api/overview") {
      const status = ledger.publicStatus();
      send(res, 200, {
        ...status,
        protocol: {
          p: PROTOCOL.p,
          tick: PROTOCOL.tick,
          max: String(PROTOCOL.max),
          lim: String(PROTOCOL.lim),
          dec: String(PROTOCOL.dec),
          deployTxid: PROTOCOL.deployTxid,
          deployInscription: PROTOCOL.deployInscription,
          deployNumber: PROTOCOL.deployNumber,
          deployHeight: PROTOCOL.deployHeight,
          deployTime: PROTOCOL.deployTime,
          firstMintId: PROTOCOL.firstMintId,
          firstMintNumber: PROTOCOL.firstMintNumber,
          firstMintHeight: PROTOCOL.firstMintHeight,
          firstMintTime: PROTOCOL.firstMintTime,
        },
        links: {
          deployTx: `https://mempool.space/tx/${PROTOCOL.deployTxid}`,
          deployInscription: `https://ordinals.com/inscription/${PROTOCOL.deployInscription}`,
          firstMint: `https://ordinals.com/inscription/${PROTOCOL.firstMintId}`,
          firstMintTx: `https://mempool.space/tx/${PROTOCOL.firstMintId.slice(0, 64)}`,
        },
      });
      return;
    }
    if (url.pathname === "/api/address") {
      const ip = req.socket.remoteAddress || "local";
      if (!allowLookup(ip)) {
        send(res, 429, { error: "查询太频繁，请稍后再试" });
        return;
      }
      const address = normalizeBtcAddress(url.searchParams.get("address") || "");
      if (!address) {
        send(res, 400, { error: "请输入主网 Bitcoin 地址：bc1（原生隔离见证或 Taproot）、1 开头或 3 开头。" });
        return;
      }
      send(res, 200, ledger.lookup(address));
      return;
    }
    if (url.pathname === "/api/health") {
      const status = ledger.publicStatus();
      send(res, 200, {
        ok: true,
        scannedHeight: status.scannedHeight,
        lastBlockTimeText: status.lastBlockTimeText,
        count: status.count,
        addressReady: status.addressReady,
        cycleMinutes: status.cycleMinutes,
        holdersUpdatedText: status.holdersUpdatedText,
        nextCycleText: status.nextCycleText,
        scanCompletedText: status.scanCompletedText,
      });
      return;
    }
    const rel = url.pathname === "/" ? "/index.html" : url.pathname;
    const file = path.normalize(path.join(PUBLIC, rel));
    if (!file.startsWith(PUBLIC)) {
      send(res, 403, { error: "forbidden" });
      return;
    }
    await sendFile(res, file);
  } catch (error) {
    if (error?.code === "ENOENT") {
      send(res, 404, { error: "not found" });
      return;
    }
    send(res, 500, { error: "服务器错误" });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`qntm tracker http://${HOST}:${PORT}`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    ledger.flush().finally(() => process.exit(0));
  });
}

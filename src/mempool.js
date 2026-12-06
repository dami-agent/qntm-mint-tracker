import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

const BASE = "https://mempool.space/api";
const USER_AGENT = "qntm-mint-tracker/0.1 (personal read-only ledger)";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createLimiter(startRps) {
  let gap = Math.ceil(1000 / startRps);
  let nextAt = 0;
  let chain = Promise.resolve();
  return {
    async take() {
      const turn = chain.then(async () => {
        const now = Date.now();
        const slot = Math.max(now, nextAt);
        nextAt = slot + gap;
        if (slot > now) await sleep(slot - now);
      });
      chain = turn.catch(() => {});
      return turn;
    },
    slowDown() {
      gap = Math.min(gap * 1.4, 1000);
    },
  };
}

async function request(url, limiter) {
  let lastError = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    await limiter.take();
    try {
      const response = await fetch(url, {
        headers: { "user-agent": USER_AGENT, accept: "*/*" },
        signal: AbortSignal.timeout(45000),
      });
      if (response.status === 429 || response.status >= 500) {
        limiter.slowDown();
        const retryAfter = Number(response.headers.get("retry-after"));
        const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 800 * 2 ** attempt;
        await sleep(wait);
        lastError = new Error(`HTTP ${response.status} ${url}`);
        continue;
      }
      if (!response.ok) {
        const text = await response.text();
        throw new Error(`HTTP ${response.status} ${url} ${text.slice(0, 180)}`);
      }
      return response;
    } catch (error) {
      lastError = error;
      if (String(error.message || "").startsWith("HTTP 4")) throw error;
      await sleep(500 * 2 ** attempt);
    }
  }
  throw lastError ?? new Error(`failed ${url}`);
}

export function createMempool(cacheDir) {
  const limiter = createLimiter(8);
  const txPath = (txid) => path.join(cacheDir, `${txid}.json`);

  async function getText(pathname) {
    const response = await request(`${BASE}${pathname}`, limiter);
    return response.text();
  }

  async function getJson(pathname) {
    const response = await request(`${BASE}${pathname}`, limiter);
    return response.json();
  }

  return {
    async getTip() {
      return Number((await getText("/blocks/tip/height")).trim());
    },
    async getBlockHash(height) {
      return (await getText(`/block-height/${height}`)).trim();
    },
    async getBlockMeta(hash) {
      return getJson(`/block/${hash}`);
    },
    async getBlockRaw(hash) {
      const response = await request(`${BASE}/block/${hash}/raw`, limiter);
      return Buffer.from(await response.arrayBuffer());
    },
    async getTx(txid) {
      await mkdir(cacheDir, { recursive: true });
      const file = txPath(txid);
      try {
        return JSON.parse(await readFile(file, "utf8"));
      } catch {
        // Cache miss.
      }
      const tx = await getJson(`/tx/${txid}`);
      const tmp = `${file}.tmp`;
      await writeFile(tmp, JSON.stringify(tx));
      await rename(tmp, file);
      return tx;
    },
    async getOutspends(txid) {
      return getJson(`/tx/${txid}/outspends`);
    },
  };
}

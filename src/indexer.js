import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { PROTOCOL, splitInscriptionId } from "./protocol.js";
import { formatShanghai } from "./time.js";
import { classifyContent } from "./validate.js";
import { locateInscriptions, nextSatpoint } from "./sat.js";
import { parseBlock } from "./block.js";
import { envelopesFromScript, bodyText } from "./envelope.js";
import { tapscriptFromWitness } from "./script.js";
import { createMempool } from "./mempool.js";
import { funderFromPreviousTxs, previousTxidsOf } from "./funder.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const DATA = path.join(ROOT, "data");
const DB_PATH = path.join(DATA, "db.json");
const STATUS_PATH = path.join(DATA, "status.json");

function emptyDb() {
  return {
    version: 1,
    scannedHeight: PROTOCOL.baselineTip,
    chainTip: PROTOCOL.baselineTip,
    lastBlockTime: 1796529604,
    resolvedTxids: [],
    mints: {},
    excluded: [],
    updatedAt: null,
  };
}

async function loadJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return fallback;
  }
}

function txidOf(id) {
  return splitInscriptionId(id)?.txid ?? null;
}

export async function openLedger(options = {}) {
  const autostart = options.autostart !== false;
  await mkdir(path.join(DATA, "cache"), { recursive: true });
  const seed = JSON.parse(await readFile(path.join(DATA, "seed.json"), "utf8"));
  const db = await loadJson(DB_PATH, emptyDb());
  if (!db.mints) db.mints = {};
  if (!db.excluded) db.excluded = [];
  if (!db.resolvedTxids) db.resolvedTxids = [];
  const excludedIds = new Set([
    ...seed.excluded.map((item) => item.id),
    ...db.excluded.map((item) => item.id),
  ]);
  for (const item of seed.excluded) {
    if (!db.excluded.some((row) => row.id === item.id)) db.excluded.push({ ...item, height: null });
  }
  for (const mint of seed.mints) {
    if (excludedIds.has(mint.id)) continue;
    if (!db.mints[mint.id]) {
      db.mints[mint.id] = {
        id: mint.id,
        num: mint.num,
        height: mint.height,
        ts: mint.ts,
        amt: mint.amt,
        genesis: null,
        owner: null,
        ownerKind: "unknown",
        satpoint: null,
        pendingSpend: false,
      };
    }
  }
  if (!Number.isInteger(db.scannedHeight)) db.scannedHeight = PROTOCOL.baselineTip;

  const mempool = createMempool(path.join(DATA, "cache"));
  const resolved = new Set(db.resolvedTxids);
  if (!db.funderResolvedTxids) db.funderResolvedTxids = [];
  const funderResolved = new Set(db.funderResolvedTxids);
  const failures = new Map();
  const spendCache = new Map();
  let saveTimer = null;
  let saving = Promise.resolve();
  let ticking = false;
  let cycleTimer = null;

  const state = {
    db,
    seedCutoff: seed.cutoff,
    message: "正在启动索引",
    error: null,
    addressReady: false,
    refreshing: false,
    txTotal: new Set(Object.keys(db.mints).map(txidOf).filter(Boolean)).size,
    txDone: resolved.size,
  };

  function recomputeReady() {
    const txids = new Set(Object.keys(db.mints).map(txidOf).filter(Boolean));
    state.txTotal = txids.size;
    state.txDone = [...txids].filter((txid) => resolved.has(txid)).length;
    state.addressReady = state.txDone >= state.txTotal && state.txTotal > 0 && !state.error;
  }

  async function persist() {
    const payload = JSON.stringify(db);
    const tmp = `${DB_PATH}.tmp`;
    await writeFile(tmp, payload);
    await rename(tmp, DB_PATH);
    const status = publicStatus();
    await writeFile(STATUS_PATH, JSON.stringify(status, null, 2));
  }

  function scheduleSave() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      saving = saving.then(() => persist()).catch((error) => {
        state.error = error.message;
      });
    }, 1500);
  }

  function totals() {
    let minted = 0;
    let count = 0;
    for (const mint of Object.values(db.mints)) {
      minted += mint.amt;
      count += 1;
    }
    return { minted, count };
  }

  function addExcluded(entry) {
    if (db.excluded.some((row) => row.id === entry.id)) return;
    db.excluded.push(entry);
    if (db.mints[entry.id]) delete db.mints[entry.id];
  }

  function addMint(mint) {
    if (db.excluded.some((row) => row.id === mint.id)) return false;
    const existing = db.mints[mint.id];
    if (existing) {
      existing.num = existing.num ?? mint.num ?? null;
      existing.height = existing.height ?? mint.height ?? null;
      existing.ts = existing.ts ?? mint.ts ?? null;
      return false;
    }
    const { minted } = totals();
    if (minted + mint.amt > PROTOCOL.max) {
      addExcluded({
        id: mint.id,
        reason: `计入后将超过 max ${PROTOCOL.max}`,
        height: mint.height ?? null,
      });
      return false;
    }
    db.mints[mint.id] = {
      id: mint.id,
      num: mint.num ?? null,
      height: mint.height ?? null,
      ts: mint.ts ?? null,
      amt: mint.amt,
      genesis: null,
      owner: null,
      ownerKind: "unknown",
      satpoint: null,
      pendingSpend: false,
    };
    return true;
  }

  async function outspends(txid, fresh = false) {
    const hit = spendCache.get(txid);
    if (!fresh && hit && Date.now() - hit.at < 20_000) return hit.value;
    const value = await mempool.getOutspends(txid);
    spendCache.set(txid, { at: Date.now(), value });
    return value;
  }

  async function resolveFunderAddress(tx) {
    const prevIds = previousTxidsOf(tx);
    if (!prevIds.length) return null;
    const prevTxs = [];
    for (const prevId of prevIds) {
      prevTxs.push(await mempool.getTx(prevId));
    }
    return funderFromPreviousTxs(prevTxs);
  }

  async function applyFunder(tx) {
    if (funderResolved.has(tx.txid)) return;
    let funder = null;
    try {
      funder = await resolveFunderAddress(tx);
    } catch (error) {
      throw error;
    }
    const wanted = Object.values(db.mints).filter((mint) => txidOf(mint.id) === tx.txid);
    for (const mint of wanted) mint.funder = funder;
    funderResolved.add(tx.txid);
    db.funderResolvedTxids = [...funderResolved];
  }

  async function follow(tx, vout, offset) {
    let current = tx;
    let currentVout = vout;
    let currentOffset = offset;
    const genesis = tx.vout[vout]?.scriptpubkey_address || null;
    for (let hop = 0; hop < 24; hop++) {
      const spends = await outspends(current.txid);
      const spend = spends?.[currentVout];
      const address = current.vout[currentVout]?.scriptpubkey_address || null;
      if (!spend?.spent) {
        return {
          genesis,
          owner: address,
          ownerKind: address ? "current" : "unknown",
          satpoint: `${current.txid}:${currentVout}:${currentOffset}`,
          pendingSpend: false,
        };
      }
      if (spend.status && spend.status.confirmed === false) {
        return {
          genesis,
          owner: address,
          ownerKind: address ? "current" : "unknown",
          satpoint: `${current.txid}:${currentVout}:${currentOffset}`,
          pendingSpend: true,
        };
      }
      const next = await mempool.getTx(spend.txid);
      if (next.status && next.status.confirmed === false) {
        return {
          genesis,
          owner: address,
          ownerKind: address ? "current" : "unknown",
          satpoint: `${current.txid}:${currentVout}:${currentOffset}`,
          pendingSpend: true,
        };
      }
      const spot = nextSatpoint(next, spend.vin, currentOffset);
      if (spot.vout == null || spot.opReturn) {
        return {
          genesis,
          owner: null,
          ownerKind: "unknown",
          satpoint: null,
          pendingSpend: false,
          note: spot.opReturn ? "铭文输出被打进 OP_RETURN" : "聪的流向离开了普通输出",
        };
      }
      current = next;
      currentVout = spot.vout;
      currentOffset = spot.offset;
    }
    return { genesis, owner: null, ownerKind: "unknown", satpoint: null, pendingSpend: false, note: "转移链过长" };
  }

  async function resolveTx(txid) {
    const tx = await mempool.getTx(txid);
    const located = locateInscriptions(tx);
    const height = tx.status?.block_height ?? null;
    const ts = tx.status?.block_time ?? null;
    for (const spot of located) {
      const id = `${txid}i${spot.index}`;
      if (db.mints[id] || db.excluded.some((row) => row.id === id)) continue;
      if (!spot.body) continue;
      const verdict = classifyContent(spot.body);
      if (verdict.kind === "mint") addMint({ id, amt: verdict.amt, height, ts, num: null });
      else if (verdict.kind === "excluded") addExcluded({ id, reason: verdict.reason, height });
    }
    const wanted = Object.values(db.mints).filter((mint) => txidOf(mint.id) === txid);
    for (const mint of wanted) {
      const index = splitInscriptionId(mint.id)?.index;
      const spot = located.find((item) => item.index === index);
      if (!spot || spot.vout == null || !spot.address) {
        mint.height = mint.height ?? height;
        mint.ts = mint.ts ?? ts;
        mint.ownerKind = "unknown";
        continue;
      }
      const holder = await follow(tx, spot.vout, spot.offset);
      mint.height = mint.height ?? height;
      mint.ts = mint.ts ?? ts;
      mint.genesis = holder.genesis;
      mint.owner = holder.owner;
      mint.ownerKind = holder.ownerKind;
      mint.satpoint = holder.satpoint;
      mint.pendingSpend = Boolean(holder.pendingSpend);
      if (holder.note) mint.note = holder.note;
    }
    await applyFunder(tx);
    resolved.add(txid);
    db.resolvedTxids = [...resolved];
    recomputeReady();
    scheduleSave();
  }

  async function backfillAddresses() {
    const txids = [...new Set(Object.keys(db.mints).map(txidOf).filter(Boolean))];
    const pending = txids.filter((txid) => !resolved.has(txid));
    state.message = pending.length ? `正在解析持有人 ${txids.length - pending.length}/${txids.length}` : "持有人已解析";
    recomputeReady();
    let cursor = 0;
    async function worker() {
      while (cursor < pending.length) {
        const txid = pending[cursor++];
        try {
          await resolveTx(txid);
          if (state.txDone % 50 === 0) {
            state.message = `正在解析持有人 ${state.txDone}/${state.txTotal}`;
            console.log(state.message);
          }
        } catch (error) {
          const count = (failures.get(txid) || 0) + 1;
          failures.set(txid, count);
          state.error = `解析 ${txid.slice(0, 12)}… 失败：${error.message}`;
          console.error(state.error);
          if (count >= 5) resolved.add(txid);
          await new Promise((resolve) => setTimeout(resolve, 1200));
        }
      }
    }
    await Promise.all(Array.from({ length: 4 }, () => worker()));
    recomputeReady();
    state.message = state.addressReady ? "持有人初次解析完成" : state.message;
    db.updatedAt = new Date().toISOString();
    scheduleSave();
    console.log(`address index ${state.txDone}/${state.txTotal}`);
  }

  async function backfillFunders() {
    const txids = [...new Set(Object.keys(db.mints).map(txidOf).filter(Boolean))];
    const pending = txids.filter((txid) => !funderResolved.has(txid));
    if (!pending.length) {
      state.message = state.message || "付款归因已完成";
      return;
    }
    state.message = `正在解析付款地址 0/${pending.length}`;
    console.log(`funder backfill start ${pending.length}`);
    let cursor = 0;
    let done = 0;
    async function worker() {
      while (cursor < pending.length) {
        const txid = pending[cursor++];
        try {
          const tx = await mempool.getTx(txid);
          await applyFunder(tx);
        } catch (error) {
          const count = (failures.get(`funder:${txid}`) || 0) + 1;
          failures.set(`funder:${txid}`, count);
          console.error(`funder ${txid.slice(0, 12)}… ${error.message}`);
          if (count >= 5) {
            const wanted = Object.values(db.mints).filter((mint) => txidOf(mint.id) === txid);
            for (const mint of wanted) {
              if (!("funder" in mint)) mint.funder = null;
            }
            funderResolved.add(txid);
            db.funderResolvedTxids = [...funderResolved];
          }
          await new Promise((resolve) => setTimeout(resolve, 800));
        }
        done += 1;
        if (done % 50 === 0 || done === pending.length) {
          state.message = `正在解析付款地址 ${done}/${pending.length}`;
          console.log(state.message);
          scheduleSave();
        }
      }
    }
    await Promise.all(Array.from({ length: 4 }, () => worker()));
    db.updatedAt = new Date().toISOString();
    scheduleSave();
    console.log(`funder backfill done ${funderResolved.size}/${txids.length}`);
  }

  function blockHasRelevantBody(tx) {
    for (const vin of tx.vin) {
      const script = tapscriptFromWitness(vin.witness);
      if (!script) continue;
      for (const env of envelopesFromScript(script)) {
        const text = bodyText(env.body);
        if (text && text.includes("qbrc-20") && text.includes("qntm")) return true;
      }
    }
    return false;
  }

  async function scanNewBlocks() {
    const tip = await mempool.getTip();
    db.chainTip = tip;
    const from = db.scannedHeight + 1;
    console.log(`incremental scan from ${from} (already scanned through ${db.scannedHeight}) tip ${tip}`);
    state.message = tip >= from ? `正在扫描区块 ${from}–${tip}` : `已扫到区块 ${db.scannedHeight}`;
    let blocked = false;
    for (let height = from; height <= tip; height++) {
      state.message = `正在扫描区块 ${height} / ${tip}`;
      try {
        const hash = await mempool.getBlockHash(height);
        const meta = await mempool.getBlockMeta(hash);
        const raw = await mempool.getBlockRaw(hash);
        const block = parseBlock(raw);
        const candidates = block.txs.filter(blockHasRelevantBody);
        console.log(`block ${height} candidates ${candidates.length}`);
        for (const tx of candidates) await resolveTx(tx.txid);
        db.scannedHeight = height;
        db.lastBlockTime = meta.timestamp || block.time;
        db.chainTip = tip;
        scheduleSave();
      } catch (error) {
        state.error = `区块 ${height}：${error.message}`;
        console.error(state.error);
        blocked = true;
        break;
      }
    }
    if (!blocked) db.scanCompletedAt = new Date().toISOString();
    state.message = state.addressReady
      ? `已扫到区块 ${db.scannedHeight}`
      : `区块已扫到 ${db.scannedHeight}，继续解析持有人`;
  }

  async function refreshAllHolders() {
    if (!state.addressReady) return;
    state.refreshing = true;
    const txids = [...new Set(Object.values(db.mints).map((mint) => mint.satpoint?.split(":")[0]).filter(Boolean))].sort();
    state.message = `正在核对全部持有人 0/${txids.length}`;
    console.log(`holder refresh start ${txids.length} outputs`);
    let cursor = 0;
    let moved = 0;
    let checked = 0;
    async function worker() {
      while (cursor < txids.length) {
        const txid = txids[cursor++];
        try {
          const tx = await mempool.getTx(txid);
          const spends = await outspends(txid, true);
          const held = Object.values(db.mints).filter((mint) => mint.satpoint?.startsWith(`${txid}:`));
          for (const mint of held) {
            const [, voutRaw, offsetRaw] = mint.satpoint.split(":");
            const vout = Number(voutRaw);
            const offset = Number(offsetRaw);
            const spend = spends?.[vout];
            const previous = mint.owner;
            if (!spend?.spent || spend.status?.confirmed === false) {
              mint.pendingSpend = Boolean(spend?.spent && spend.status?.confirmed === false);
              continue;
            }
            const holder = await follow(tx, vout, offset);
            mint.genesis = mint.genesis || holder.genesis;
            mint.owner = holder.owner;
            mint.ownerKind = holder.ownerKind;
            mint.satpoint = holder.satpoint;
            mint.pendingSpend = Boolean(holder.pendingSpend);
            if (holder.note) mint.note = holder.note;
            if (holder.owner && previous && holder.owner !== previous) moved += 1;
          }
        } catch (error) {
          console.error(`holder refresh ${txid.slice(0, 12)}… ${error.message}`);
        }
        checked += 1;
        if (checked % 100 === 0) state.message = `正在核对全部持有人 ${checked}/${txids.length}`;
      }
    }
    try {
      await Promise.all(Array.from({ length: 4 }, () => worker()));
      db.holdersUpdatedAt = new Date().toISOString();
      db.updatedAt = db.holdersUpdatedAt;
      state.message = `持有人已核对 · 区块 ${db.scannedHeight}${moved ? ` · 本轮转移 ${moved} 笔` : ""}`;
      console.log(`holder refresh done moved=${moved} at ${db.holdersUpdatedAt}`);
      scheduleSave();
    } catch (error) {
      state.error = `核对持有人失败：${error.message}`;
      console.error(state.error);
    } finally {
      state.refreshing = false;
    }
  }

  function armCycle(delay) {
    if (cycleTimer) clearTimeout(cycleTimer);
    state.nextCycleAt = Date.now() + delay;
    console.log(`next 5-minute cycle at ${formatShanghai(state.nextCycleAt / 1000)} (in ${Math.round(delay / 1000)}s)`);
    cycleTimer = setTimeout(() => {
      runCycle().catch((error) => console.error(error));
    }, delay);
  }

  async function runCycle() {
    if (ticking) return;
    const started = Date.now();
    state.nextCycleAt = started + PROTOCOL.cycleMs;
    ticking = true;
    try {
      console.log("cycle start: new blocks after last height, then full holder refresh");
      await scanNewBlocks();
      await backfillAddresses();
      await backfillFunders();
      if (state.addressReady) await refreshAllHolders();
      else state.message = `区块已扫到 ${db.scannedHeight}，持有人索引 ${state.txDone}/${state.txTotal}`;
      saving = saving.then(() => persist());
      await saving;
      if (state.addressReady && !state.error) state.error = null;
      console.log(`cycle done scanned=${db.scannedHeight} blockTime=${formatShanghai(db.lastBlockTime)} holders=${db.holdersUpdatedAt || "not-yet"} ready=${state.addressReady} funders=${funderResolved.size}`);
    } catch (error) {
      state.error = error.message;
      console.error(error);
    } finally {
      ticking = false;
      const elapsed = Date.now() - started;
      armCycle(Math.max(0, PROTOCOL.cycleMs - elapsed));
    }
  }

  function loop() {
    runCycle().catch((error) => console.error(error));
  }

  function publicStatus() {
    const { minted, count } = totals();
    const pct = (minted / PROTOCOL.max) * 100;
    return {
      minted,
      max: PROTOCOL.max,
      count,
      progress: Math.round(pct * 100) / 100,
      stillMinting: minted < PROTOCOL.max,
      remainingAmt: Math.max(0, PROTOCOL.max - minted),
      scannedHeight: db.scannedHeight,
      chainTip: db.chainTip,
      lastBlockTime: db.lastBlockTime,
      lastBlockTimeText: formatShanghai(db.lastBlockTime),
      baselineCutoff: "2026-12-06 12:26:52",
      checkpointHeight: PROTOCOL.checkpointHeight,
      checkpointTime: PROTOCOL.checkpointTime,
      cycleMinutes: 5,
      scanCompletedAt: db.scanCompletedAt || null,
      scanCompletedText: db.scanCompletedAt ? formatShanghai(Date.parse(db.scanCompletedAt) / 1000) : null,
      holdersUpdatedAt: db.holdersUpdatedAt || null,
      holdersUpdatedText: db.holdersUpdatedAt ? formatShanghai(Date.parse(db.holdersUpdatedAt) / 1000) : null,
      nextCycleAt: state.nextCycleAt || null,
      nextCycleText: state.nextCycleAt ? formatShanghai(state.nextCycleAt / 1000) : null,
      updatedAt: db.holdersUpdatedAt || db.updatedAt,
      updatedAtText: db.holdersUpdatedAt ? formatShanghai(Date.parse(db.holdersUpdatedAt) / 1000) : null,
      addressReady: state.addressReady,
      txDone: state.txDone,
      txTotal: state.txTotal,
      message: PROTOCOL.frozen ? "冻结快照：不再扫新块。" : state.message,
      error: state.error,
      excludedCount: db.excluded.length,
      excluded: db.excluded.slice(0, 12),
      pendingSpendCount: Object.values(db.mints).filter((mint) => mint.pendingSpend).length,
      funderTxDone: funderResolved.size,
      funderTxTotal: new Set(Object.keys(db.mints).map(txidOf).filter(Boolean)).size,
      frozen: true,
      frozenLabel: "冻结快照",
      capReached: {
        height: 978978,
        time: "2026-12-06 13:59:15",
        beforeAmt: 20_502_000,
        includedInBlock: 498,
        excludedSameBlock: 1628,
        deployHeight: PROTOCOL.deployHeight,
        deployTime: PROTOCOL.deployTime,
        firstMintHeight: PROTOCOL.firstMintHeight,
        firstMintTime: PROTOCOL.firstMintTime,
      },
      indexRange: {
        deployHeight: 978866,
        deployTime: "2026-12-05 17:56:02",
        firstMintHeight: 978868,
        firstMintTime: "2026-12-05 18:19:38",
        capHeight: 978978,
        capTime: "2026-12-06 13:59:15",
        holderSnapshotHeight: db.scannedHeight,
        holderSnapshotTime: formatShanghai(db.lastBlockTime),
      },
    };
  }

  function mintRow(mint) {
    return {
      id: mint.id,
      number: mint.num,
      amt: mint.amt,
      block: mint.height,
      time: formatShanghai(mint.ts),
      ts: mint.ts,
      genesis: mint.genesis,
      owner: mint.owner,
      ownerKind: mint.ownerKind,
      funder: mint.funder || null,
      pendingSpend: Boolean(mint.pendingSpend),
      mempool: `https://mempool.space/tx/${txidOf(mint.id)}`,
      ordinals: `https://ordinals.com/inscription/${mint.id}`,
    };
  }

  function lookup(address) {
    const inscriptions = [];
    const transferred = [];
    const unknownGenesis = [];
    const funded = [];
    const seen = new Set();
    for (const mint of Object.values(db.mints)) {
      const row = mintRow(mint);
      if (mint.ownerKind === "current" && mint.owner === address) {
        inscriptions.push(row);
        seen.add(mint.id);
      } else if (mint.genesis === address && mint.owner !== address) transferred.push(row);
      else if (mint.genesis === address && mint.ownerKind !== "current") unknownGenesis.push(row);
      if (mint.funder === address && mint.ownerKind === "current" && mint.owner && mint.owner !== address && !seen.has(mint.id)) {
        funded.push(row);
        seen.add(mint.id);
      }
    }
    inscriptions.sort((a, b) => (a.block ?? 0) - (b.block ?? 0) || (a.number ?? 0) - (b.number ?? 0) || a.id.localeCompare(b.id));
    funded.sort((a, b) => (a.block ?? 0) - (b.block ?? 0) || (a.number ?? 0) - (b.number ?? 0) || a.id.localeCompare(b.id));
    const balance = inscriptions.reduce((sum, row) => sum + row.amt, 0);
    const fundedBalance = funded.reduce((sum, row) => sum + row.amt, 0);
    const destinations = Object.create(null);
    for (const row of funded) {
      if (!row.owner) continue;
      if (!destinations[row.owner]) destinations[row.owner] = { address: row.owner, balance: 0, count: 0 };
      destinations[row.owner].balance += row.amt;
      destinations[row.owner].count += 1;
    }
    return {
      address,
      partial: !state.addressReady,
      ownership: "current",
      ownershipLabel: "当前持有人",
      balance,
      count: inscriptions.length,
      inscriptions,
      fundedBalance,
      fundedCount: funded.length,
      funded,
      fundedDestinations: Object.values(destinations).sort((a, b) => b.balance - a.balance || a.address.localeCompare(b.address)),
      transferredAway: transferred.length,
      transferred: transferred.slice(0, 30),
      unresolvedHere: unknownGenesis.length,
      holdersUpdatedAt: db.holdersUpdatedAt || null,
      holdersUpdatedText: db.holdersUpdatedAt ? formatShanghai(Date.parse(db.holdersUpdatedAt) / 1000) : null,
      scannedHeight: db.scannedHeight,
      lastBlockTimeText: formatShanghai(db.lastBlockTime),
      message: state.addressReady
        ? "余额是这些有效 mint 铭文的 amt 之和，按最近一轮核对的当前持有人计算。当前持有人是铭文所在、且链上尚未被确认花费的输出地址。若这一轮发现输出已被花费，余额会从旧地址去掉，记到新地址。付款地址查询只会合并该付款资助打出、且归因明确的有效 mint。"
        : `持有人索引还没建完（${state.txDone}/${state.txTotal} 笔交易）。下面的数字可能偏低，请等索引完成后再当作结果。`,
    };
  }

  async function runOnce() {
    if (ticking) throw new Error("cycle already running");
    ticking = true;
    try {
      if (PROTOCOL.frozen) {
        console.log("one-shot skipped: PROTOCOL.frozen=true");
        state.message = "冻结快照：不再扫新块";
        return;
      }
      const fast = process.env.QNTM_FAST_PUBLISH === "1";
      console.log(fast
        ? "one-shot FAST: new blocks only (skip full funder/holder refresh)"
        : "one-shot cycle start: new blocks after last height, then full holder refresh");
      await scanNewBlocks();
      await backfillAddresses();
      if (!fast) {
        await backfillFunders();
        if (state.addressReady) await refreshAllHolders();
        else state.message = `区块已扫到 ${db.scannedHeight}，持有人索引 ${state.txDone}/${state.txTotal}`;
      } else {
        db.holdersUpdatedAt = db.holdersUpdatedAt || new Date().toISOString();
        db.updatedAt = new Date().toISOString();
        state.message = `快速发布：已扫到区块 ${db.scannedHeight}（跳过全量付款/持有人重核）`;
        console.log(state.message);
      }
      saving = saving.then(() => persist());
      await saving;
      console.log(`one-shot done scanned=${db.scannedHeight} blockTime=${formatShanghai(db.lastBlockTime)} holders=${db.holdersUpdatedAt || "not-yet"} ready=${state.addressReady} funders=${funderResolved.size}`);
    } catch (error) {
      state.error = error.message;
      console.error(error);
      throw error;
    } finally {
      ticking = false;
    }
  }

  recomputeReady();
  if (autostart && !PROTOCOL.frozen) loop();
  else if (autostart && PROTOCOL.frozen) {
    state.message = "冻结快照：不再扫新块";
    console.log("PROTOCOL.frozen=true: indexer autostart cycle disabled");
  }
  return { state, lookup, publicStatus, flush: () => persist(), runOnce, backfillFunders };
}

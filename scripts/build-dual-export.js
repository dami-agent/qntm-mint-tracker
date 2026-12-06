import { readFileSync, existsSync } from "node:fs";
import { mkdir, writeFile, cp } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PROTOCOL, splitInscriptionId } from "../src/protocol.js";
import { formatShanghai } from "../src/time.js";
import { locateInscriptions } from "../src/sat.js";
import { classifyContent } from "../src/validate.js";
import { funderFromPreviousTxs, previousTxidsOf } from "../src/funder.js";
import { createMempool } from "../src/mempool.js";
import { VAULT_RULE_TEXT, countGenesisOutpoints, vaultMorphology } from "../src/vault.js";
import { buildHolders, buildFunders, buildFunderList, buildOverview } from "./export-static.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const CACHE = path.join(ROOT, "data", "cache");
const outDir = process.env.SITE_DIR || path.join(ROOT, "site");

function loadTx(txid) {
  const file = path.join(CACHE, `${txid}.json`);
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf8"));
}

function mintSortKey(row) {
  return [row.height ?? 0, row.txid, row.index];
}

function cmpMint(a, b) {
  const ka = mintSortKey(a);
  const kb = mintSortKey(b);
  return ka[0] - kb[0] || String(ka[1]).localeCompare(String(kb[1])) || ka[2] - kb[2];
}

function applyMax(rows) {
  const kept = [];
  const excluded = [];
  let minted = 0;
  for (const row of rows) {
    if (minted + row.amt > PROTOCOL.max) {
      excluded.push({ id: row.id, reason: `计入后将超过 max ${PROTOCOL.max}`, height: row.height ?? null });
      continue;
    }
    minted += row.amt;
    kept.push(row);
  }
  return { kept, excluded, minted };
}

function toDbMint(row) {
  return {
    id: row.id,
    num: row.num ?? null,
    height: row.height ?? null,
    ts: row.ts ?? null,
    amt: row.amt,
    genesis: row.genesis,
    owner: row.owner,
    ownerKind: row.ownerKind,
    satpoint: row.satpoint,
    pendingSpend: Boolean(row.pendingSpend),
    funder: row.funder ?? null,
    vault: Boolean(row.vault),
    vaultReason: row.vaultReason || null,
  };
}

function fakeLedger(mints, excluded, meta) {
  const db = {
    mints: Object.fromEntries(mints.map((m) => [m.id, m])),
    excluded,
    scannedHeight: meta.scannedHeight,
    chainTip: meta.chainTip,
    lastBlockTime: meta.lastBlockTime,
    holdersUpdatedAt: meta.holdersUpdatedAt,
    scanCompletedAt: meta.scanCompletedAt,
    updatedAt: meta.updatedAt,
    resolvedTxids: [],
    funderResolvedTxids: [],
  };
  const state = {
    db,
    addressReady: true,
    txDone: 1,
    txTotal: 1,
    message: "",
    error: null,
    nextCycleAt: null,
  };
  // Minimal surface matching buildOverview/publicStatus needs:
  return {
    state,
    publicStatus() {
      const minted = mints.reduce((s, m) => s + m.amt, 0);
      const count = mints.length;
      const pct = (minted / PROTOCOL.max) * 100;
      const first = [...mints].sort(cmpMint)[0];
      const last = [...mints].sort(cmpMint).at(-1);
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
        nextCycleAt: null,
        nextCycleText: null,
        updatedAt: db.holdersUpdatedAt || db.updatedAt,
        updatedAtText: db.holdersUpdatedAt ? formatShanghai(Date.parse(db.holdersUpdatedAt) / 1000) : null,
        addressReady: true,
        txDone: 1,
        txTotal: 1,
        message: state.message,
        error: null,
        excludedCount: excluded.length,
        excluded: excluded.slice(0, 12),
        pendingSpendCount: mints.filter((m) => m.pendingSpend).length,
        frozen: Boolean(meta.frozen),
        frozenLabel: meta.frozen ? "冻结快照" : null,
        liveScan: Boolean(meta.liveScan),
        funderTxDone: mints.filter((m) => "funder" in m).length,
        funderTxTotal: new Set(mints.map((m) => splitInscriptionId(m.id)?.txid).filter(Boolean)).size,
        capReached: meta.modeId === "all"
          ? {
              height: 978978,
              time: "2026-12-06 13:59:15",
              beforeAmt: 20_502_000,
              includedInBlock: 498,
              excludedSameBlock: 1628,
              deployHeight: PROTOCOL.deployHeight,
              deployTime: PROTOCOL.deployTime,
              firstMintHeight: PROTOCOL.firstMintHeight,
              firstMintTime: PROTOCOL.firstMintTime,
            }
          : minted >= PROTOCOL.max && last
            ? {
                height: last.height,
                time: formatShanghai(last.ts),
                beforeAmt: null,
                includedInBlock: null,
                excludedSameBlock: null,
                deployHeight: PROTOCOL.deployHeight,
                deployTime: PROTOCOL.deployTime,
                firstMintHeight: first?.height ?? null,
                firstMintTime: first ? formatShanghai(first.ts) : null,
              }
            : null,
        indexRange: {
          deployHeight: PROTOCOL.deployHeight,
          deployTime: PROTOCOL.deployTime,
          firstMintHeight: first?.height ?? PROTOCOL.firstMintHeight,
          firstMintTime: first ? formatShanghai(first.ts) : PROTOCOL.firstMintTime,
          capHeight: meta.modeId === "all"
            ? 978978
            : (minted >= PROTOCOL.max ? last?.height ?? null : null),
          capTime: meta.modeId === "all"
            ? "2026-12-06 13:59:15"
            : (minted >= PROTOCOL.max && last ? formatShanghai(last.ts) : null),
          holderSnapshotHeight: db.scannedHeight,
          holderSnapshotTime: formatShanghai(db.lastBlockTime),
          modeEndHeight: last?.height ?? null,
          modeEndTime: last ? formatShanghai(last.ts) : null,
        },
      };
    },
  };
}

async function resolveFunder(tx, mempool) {
  const prevIds = previousTxidsOf(tx);
  if (!prevIds.length) return null;
  const prevTxs = [];
  for (const id of prevIds) {
    let prev = loadTx(id);
    if (!prev) prev = await mempool.getTx(id);
    prevTxs.push(prev);
  }
  return funderFromPreviousTxs(prevTxs);
}

async function main() {
  const { openLedger } = await import("../src/indexer.js");
  const ledger = await openLedger({ autostart: false });
  const db = ledger.state.db;
  const mempool = createMempool(CACHE);

  console.log("collecting JSON-valid mint candidates (db.mints + max-excluded)");
  const byId = new Map();

  for (const mint of Object.values(db.mints)) {
    const parts = splitInscriptionId(mint.id);
    if (!parts) continue;
    byId.set(mint.id, {
      id: mint.id,
      txid: parts.txid,
      index: parts.index,
      num: mint.num,
      height: mint.height,
      ts: mint.ts,
      amt: mint.amt,
      genesis: mint.genesis,
      owner: mint.owner,
      ownerKind: mint.ownerKind,
      satpoint: mint.satpoint,
      pendingSpend: mint.pendingSpend,
      funder: mint.funder,
      source: "minted",
    });
  }

  const maxExcluded = db.excluded.filter((e) => String(e.reason || "").includes("max"));
  let recovered = 0;
  for (const item of maxExcluded) {
    if (byId.has(item.id)) continue;
    const parts = splitInscriptionId(item.id);
    if (!parts) continue;
    const tx = loadTx(parts.txid);
    if (!tx) continue;
    const located = locateInscriptions(tx);
    const spot = located.find((x) => x.index === parts.index);
    if (!spot?.body) continue;
    const verdict = classifyContent(spot.body);
    if (verdict.kind !== "mint") continue;
    const genesis = spot.address || tx.vout[spot.vout]?.scriptpubkey_address || null;
    byId.set(item.id, {
      id: item.id,
      txid: parts.txid,
      index: parts.index,
      num: null,
      height: item.height ?? tx.status?.block_height ?? null,
      ts: tx.status?.block_time ?? null,
      amt: verdict.amt,
      genesis,
      owner: genesis,
      ownerKind: genesis ? "current" : "unknown",
      satpoint: spot.vout != null ? `${parts.txid}:${spot.vout}:${spot.offset ?? 0}` : null,
      pendingSpend: false,
      funder: undefined,
      source: "max-excluded-recovered",
    });
    recovered += 1;
  }
  console.log(`candidates ${byId.size} (recovered max-ex ${recovered})`);

  // Attach genesis output type
  let typed = 0;
  for (const row of byId.values()) {
    const tx = loadTx(row.txid);
    if (!tx) continue;
    let vout = null;
    if (row.satpoint?.startsWith(`${row.txid}:`)) vout = Number(row.satpoint.split(":")[1]);
    if (vout == null || !tx.vout[vout]) {
      const hit = tx.vout.findIndex((o) => o.scriptpubkey_address === row.genesis);
      vout = hit >= 0 ? hit : null;
    }
    if (vout == null) continue;
    row.genesisType = tx.vout[vout].scriptpubkey_type || null;
    row.genesisValue = tx.vout[vout].value ?? null;
    row.genesisOutpoint = `${row.txid}:${vout}`;
    if (!row.genesis) row.genesis = tx.vout[vout].scriptpubkey_address || null;
    typed += 1;
  }
  console.log("typed genesis outs", typed);

  const rows = [...byId.values()].filter((r) => r.amt && r.genesis && r.genesisOutpoint);
  const counts = countGenesisOutpoints(rows);
  for (const row of rows) {
    const morph = vaultMorphology(row.genesisType, row.genesis, counts);
    row.vault = morph.vault;
    row.vaultReason = morph.reason;
  }
  console.log(
    "vault morph true",
    rows.filter((r) => r.vault).length,
    "false",
    rows.filter((r) => !r.vault).length,
  );
  const reasons = {};
  for (const r of rows) reasons[r.vaultReason] = (reasons[r.vaultReason] || 0) + 1;
  console.log("vault reasons", reasons);

  // Enrich missing funders for rows we will keep in either mode
  try {
    const prevPath = path.join(ROOT, "site", "data", "funders.json");
    if (existsSync(prevPath)) {
      const prev = JSON.parse(readFileSync(prevPath, "utf8"));
      let hit = 0;
      for (const [addr, entry] of Object.entries(prev)) {
        for (const ins of entry.inscriptions || []) {
          const row = byId.get(ins.id);
          if (row && row.funder === undefined) {
            row.funder = addr;
            hit += 1;
          }
        }
      }
      console.log("preloaded funders from site funders.json", hit);
    }
  } catch (error) {
    console.error("preload funders failed", error.message);
  }

  // For remaining rows still on db.mints with owner===possible self-fund, leave to enrich.
  const needFunder = rows.filter((r) => r.funder === undefined);
  const byTx = new Map();
  for (const row of needFunder) {
    if (!byTx.has(row.txid)) byTx.set(row.txid, []);
    byTx.get(row.txid).push(row);
  }
  console.log("funder enrich txs", byTx.size);
  let done = 0;
  const txids = [...byTx.keys()];
  let cursor = 0;
  async function worker() {
    while (cursor < txids.length) {
      const txid = txids[cursor++];
      const group = byTx.get(txid);
      try {
        let tx = loadTx(txid);
        if (!tx) tx = await mempool.getTx(txid);
        const funder = await resolveFunder(tx, mempool);
        for (const row of group) row.funder = funder;
      } catch (error) {
        console.error(`funder ${txid.slice(0, 12)}… ${error.message}`);
        for (const row of group) row.funder = null;
      }
      done += 1;
      if (done % 200 === 0 || done === txids.length) console.log(`funder enrich ${done}/${txids.length}`);
    }
  }
  await Promise.all(Array.from({ length: 4 }, () => worker()));

  const meta = {
    scannedHeight: db.scannedHeight,
    chainTip: db.chainTip,
    lastBlockTime: db.lastBlockTime,
    holdersUpdatedAt: db.holdersUpdatedAt,
    scanCompletedAt: db.scanCompletedAt,
    updatedAt: db.updatedAt,
  };

  // OLD mode: keep existing db.mints set exactly (already max-applied historically)
  const allRows = Object.values(db.mints).map((m) => {
    const row = byId.get(m.id);
    return toDbMint({
      ...m,
      vault: row?.vault || false,
      vaultReason: row?.vaultReason || "unknown",
      funder: row?.funder ?? m.funder ?? null,
    });
  });

  // NEW mode: vault-only among all JSON-valid candidates, then apply max in order
  const vaultCandidates = rows.filter((r) => r.vault).sort(cmpMint);
  const vaultApplied = applyMax(vaultCandidates);
  const vaultRows = vaultApplied.kept.map(toDbMint);
  const vaultExcluded = [
    ...db.excluded.filter((e) => !String(e.reason || "").includes("max")),
    ...rows.filter((r) => !r.vault).map((r) => ({
      id: r.id,
      reason: r.vaultReason === "not_p2wsh" ? "铸造输出不是一次性 P2WSH 金库形态" : "铸造输出复用了同一 P2WSH 地址，不符合一次性金库形态",
      height: r.height ?? null,
    })),
    ...vaultApplied.excluded,
  ];

  console.log("mode all", allRows.length, allRows.reduce((s, m) => s + m.amt, 0));
  console.log("mode vault", vaultRows.length, vaultApplied.minted, "excludedOverMax", vaultApplied.excluded.length);

  const REVEAL_RULE_TEXT =
    "提交-揭示：铸造落在原生 P2WSH；首次花费须在 witness 揭开 redeem script。匹配 Espresso PQSB 官方 SegWit 布局（p2wsh-pins / p2wsh-nopins / p2wsh-first 等）→ 已确认有效；其他脚本 → 作废；尚未花费 → 薛定谔/待揭示。同一地址一旦有任一 UTXO 揭开，同脚本地址上其余铸造一并定性。供应只计已确认有效。";

  const revealPath = path.join(ROOT, "data", "reveal-status.json");
  if (!existsSync(revealPath)) {
    throw new Error("missing data/reveal-status.json — run scripts/classify-reveal.py first");
  }
  const reveal = JSON.parse(readFileSync(revealPath, "utf8"));
  const revealOf = (id) => reveal.inscriptions?.[id]?.status || "not_p2wsh";

  const confirmedRows = [];
  const burnedRows = [];
  const schrodingerRows = [];
  for (const row of rows) {
    const st = revealOf(row.id);
    row.revealStatus = st;
    if (st === "confirmed") confirmedRows.push(row);
    else if (st === "burned") burnedRows.push(row);
    else if (st === "schrodinger") schrodingerRows.push(row);
  }
  confirmedRows.sort(cmpMint);
  const revealCap = applyMax(confirmedRows);
  const revealRows = revealCap.kept.map(toDbMint);
  const revealExcluded = [
    ...burnedRows.map((r) => ({ id: r.id, reason: "揭示脚本非官方 PQSB 模板（作废）", height: r.height ?? null })),
    ...schrodingerRows.map((r) => ({ id: r.id, reason: "尚未花费：薛定谔/待揭示，不计入已确认供应", height: r.height ?? null })),
    ...revealCap.excluded,
    ...rows.filter((r) => revealOf(r.id) === "not_p2wsh").map((r) => ({ id: r.id, reason: "非原生 P2WSH 接收", height: r.height ?? null })),
  ];

  const modes = {
    reveal: {
      id: "reveal",
      label: "PQSB 揭示确认（默认）",
      shortLabel: "揭示确认",
      description: "按部署者 CryptoPoltr 的提交-揭示规则：已确认有效 / 作废 / 待揭示三档；供应只计已确认有效。",
      rule: REVEAL_RULE_TEXT,
      default: true,
    },
    morph: {
      id: "morph",
      label: "金库形态预统计",
      shortLabel: "形态预统计",
      description: "未揭示前的形态预统计：原生 P2WSH 且每地址仅一个铸造 UTXO（同 UTXO 多铭文计入）。不是最终确认。",
      rule: VAULT_RULE_TEXT,
      default: false,
    },
    vault: {
      id: "vault",
      label: "金库形态预统计",
      shortLabel: "形态预统计",
      description: "兼容旧链接：同 morph。",
      rule: VAULT_RULE_TEXT,
      default: false,
    },
    all: {
      id: "all",
      label: "全部规范 mint",
      shortLabel: "全部规范 mint",
      description: "只要铭文 JSON 规范且未超 max 即计入，不区分接收地址是否为金库。",
      rule: "单一 JSON：p=qbrc-20、op=mint、tick=qntm、amt 为正整数且 ≤ 1000；按区块/铭文顺序累计到 max。",
      default: false,
    },
  };

  const revealMintedAmt = revealRows.reduce((s, r) => s + r.amt, 0);
  const revealOpen = revealMintedAmt < PROTOCOL.max;
  const scanMessage = revealOpen
    ? "揭示确认口径尚未满额：本站约每 5 分钟扫一次链上新块，并更新各口径。"
    : "揭示确认口径已满额：已停止为供应扫新铸造；持有人核对停在满额时高度。";

  const revealStats = {
    confirmedCount: reveal.counts?.confirmed ?? confirmedRows.length,
    confirmedAmt: reveal.amounts?.confirmed ?? confirmedRows.reduce((s, r) => s + r.amt, 0),
    burnedCount: reveal.counts?.burned ?? burnedRows.length,
    burnedAmt: reveal.amounts?.burned ?? burnedRows.reduce((s, r) => s + r.amt, 0),
    schrodingerCount: reveal.counts?.schrodinger ?? schrodingerRows.length,
    schrodingerAmt: reveal.amounts?.schrodinger ?? schrodingerRows.reduce((s, r) => s + r.amt, 0),
    catalogue: reveal.catalogueSegwit || [],
    espressoTip: reveal.espressoTip ?? null,
    samples: reveal.samples || [],
  };

  async function writeMode(modeId, mintRows, excluded, ruleText) {
    const modeMeta = { ...meta, modeId, frozen: !revealOpen, liveScan: revealOpen };
    const fake = fakeLedger(mintRows, excluded, modeMeta);
    const overview = buildOverview(fake);
    overview.mode = modes[modeId];
    overview.modes = modes;
    overview.vaultRule = ruleText;
    overview.frozen = !revealOpen;
    overview.liveScan = revealOpen;
    overview.message = scanMessage;
    overview.revealStats = revealStats;
    const holders = buildHolders(fake);
    const funders = buildFunders(fake);
    const funderList = buildFunderList(fake);
    overview.funderListCount = funderList.rows.length;
    overview.unattributed = { count: funderList.unattributedCount, amt: funderList.unattributedAmt };
    overview.vaultStats = {
      candidates: rows.length,
      morphPass: rows.filter((r) => r.vault).length,
      morphFail: rows.filter((r) => !r.vault).length,
      reasons,
    };
    const dir = path.join(outDir, "data", "modes", modeId);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "overview.json"), `${JSON.stringify(overview)}\n`);
    await writeFile(path.join(dir, "holders.json"), `${JSON.stringify(holders)}\n`);
    await writeFile(path.join(dir, "funders.json"), `${JSON.stringify(funders)}\n`);
    await writeFile(path.join(dir, "funder-list.json"), `${JSON.stringify(funderList)}\n`);
    return {
      modeId,
      count: overview.count,
      minted: overview.minted,
      stillMinting: overview.stillMinting,
      funderList: funderList.rows.length,
      unattributed: overview.unattributed,
      indexRange: overview.indexRange,
    };
  }

  await mkdir(path.join(outDir, "data"), { recursive: true });
  for (const name of ["index.html", "app.js", "styles.css"]) {
    await cp(path.join(ROOT, "public", name), path.join(outDir, name));
  }
  await writeFile(path.join(outDir, ".nojekyll"), "");
  await writeFile(
    path.join(outDir, "data", "modes.json"),
    `${JSON.stringify({ defaultMode: "reveal", modes, vaultRule: REVEAL_RULE_TEXT, revealRule: REVEAL_RULE_TEXT, morphRule: VAULT_RULE_TEXT, frozen: !revealOpen, liveScan: revealOpen, revealStats }, null, 2)}\n`,
  );

  const summary = {
    reveal: await writeMode("reveal", revealRows, revealExcluded, REVEAL_RULE_TEXT),
    morph: await writeMode("morph", vaultRows, vaultExcluded, VAULT_RULE_TEXT),
    vault: await writeMode("vault", vaultRows, vaultExcluded, VAULT_RULE_TEXT),
    all: await writeMode("all", allRows, db.excluded, modes.all.rule),
    revealStats,
  };

  for (const name of ["overview.json", "holders.json", "funders.json", "funder-list.json"]) {
    await cp(path.join(outDir, "data", "modes", "reveal", name), path.join(outDir, "data", name));
  }

  console.log(JSON.stringify(summary, null, 2));

}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

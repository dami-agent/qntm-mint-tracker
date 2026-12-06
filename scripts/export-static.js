import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PROTOCOL, splitInscriptionId } from "../src/protocol.js";
import { formatShanghai } from "../src/time.js";

const ROOT = path.resolve(import.meta.dirname, "..");

export function buildOverview(ledger) {
  const status = ledger.publicStatus();
  return {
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
  };
}

function mintRow(mint) {
  const txid = splitInscriptionId(mint.id)?.txid;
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
    mempool: txid ? `https://mempool.space/tx/${txid}` : null,
    ordinals: `https://ordinals.com/inscription/${mint.id}`,
  };
}

function emptyHolder() {
  return {
    balance: 0,
    count: 0,
    inscriptions: [],
    transferredAway: 0,
    transferred: [],
    unresolvedHere: 0,
  };
}

export function buildHolders(ledger) {
  const holders = Object.create(null);
  const ensure = (address) => {
    if (!holders[address]) holders[address] = emptyHolder();
    return holders[address];
  };

  for (const mint of Object.values(ledger.state.db.mints)) {
    const row = mintRow(mint);
    if (mint.ownerKind === "current" && mint.owner) {
      const current = ensure(mint.owner);
      current.balance += mint.amt;
      current.count += 1;
      current.inscriptions.push(row);
    }
    if (mint.genesis && mint.genesis !== mint.owner) {
      const genesis = ensure(mint.genesis);
      if (mint.ownerKind === "current") {
        genesis.transferredAway += 1;
        if (genesis.transferred.length < 30) genesis.transferred.push(row);
      } else {
        genesis.unresolvedHere += 1;
      }
    } else if (mint.genesis && mint.ownerKind !== "current") {
      const genesis = ensure(mint.genesis);
      genesis.unresolvedHere += 1;
    }
  }

  for (const entry of Object.values(holders)) {
    entry.inscriptions.sort(
      (a, b) =>
        (a.block ?? 0) - (b.block ?? 0) ||
        (a.number ?? 0) - (b.number ?? 0) ||
        a.id.localeCompare(b.id),
    );
  }
  return holders;
}

function emptyFunder() {
  return {
    balance: 0,
    count: 0,
    inscriptions: [],
    destinations: Object.create(null),
  };
}

export function buildFunders(ledger) {
  const funders = Object.create(null);
  for (const mint of Object.values(ledger.state.db.mints)) {
    if (!mint.funder || mint.ownerKind !== "current" || !mint.owner) continue;
    // Only merge mints currently sitting on independent addresses funded by this payer.
    // If the payer still holds the mint themselves, holders.json already covers that.
    if (mint.owner === mint.funder) continue;
    const row = mintRow(mint);
    if (!funders[mint.funder]) funders[mint.funder] = emptyFunder();
    const entry = funders[mint.funder];
    entry.balance += mint.amt;
    entry.count += 1;
    entry.inscriptions.push(row);
    if (!entry.destinations[mint.owner]) {
      entry.destinations[mint.owner] = { address: mint.owner, balance: 0, count: 0 };
    }
    entry.destinations[mint.owner].balance += mint.amt;
    entry.destinations[mint.owner].count += 1;
  }

  const out = Object.create(null);
  for (const [address, entry] of Object.entries(funders)) {
    entry.inscriptions.sort(
      (a, b) =>
        (a.block ?? 0) - (b.block ?? 0) ||
        (a.number ?? 0) - (b.number ?? 0) ||
        a.id.localeCompare(b.id),
    );
    out[address] = {
      balance: entry.balance,
      count: entry.count,
      inscriptions: entry.inscriptions,
      destinations: Object.values(entry.destinations).sort(
        (a, b) => b.balance - a.balance || a.address.localeCompare(b.address),
      ),
    };
  }
  return out;
}

export function buildFunderList(ledger) {
  const map = Object.create(null);
  let unattributedCount = 0;
  let unattributedAmt = 0;
  for (const mint of Object.values(ledger.state.db.mints)) {
    if (!mint.funder) {
      unattributedCount += 1;
      unattributedAmt += mint.amt;
      continue;
    }
    if (mint.ownerKind !== "current" || !mint.owner) continue;
    if (!map[mint.funder]) {
      map[mint.funder] = {
        address: mint.funder,
        balance: 0,
        count: 0,
        destinations: new Set(),
      };
    }
    const entry = map[mint.funder];
    entry.balance += mint.amt;
    entry.count += 1;
    entry.destinations.add(mint.owner);
  }
  const rows = Object.values(map)
    .map((entry) => ({
      address: entry.address,
      balance: entry.balance,
      count: entry.count,
      destinationCount: entry.destinations.size,
    }))
    .sort((a, b) => b.balance - a.balance || a.address.localeCompare(b.address));
  return { rows, unattributedCount, unattributedAmt };
}

export async function writeSite(outDir, overview, holders, funders, funderList) {
  await mkdir(path.join(outDir, "data"), { recursive: true });
  const assetV = process.env.ASSET_VERSION || Date.now().toString(36);
  for (const name of ["index.html", "app.js", "styles.css"]) {
    const src = path.join(ROOT, "public", name);
    const dest = path.join(outDir, name);
    if (name === "index.html") {
      let html = await readFile(src, "utf8");
      html = html.replace(/(styles\.css|app\.js)(\?v=[^"']*)?/g, `$1?v=${assetV}`);
      await writeFile(dest, html);
    } else {
      await cp(src, dest);
    }
  }
  await writeFile(path.join(outDir, "data", "overview.json"), `${JSON.stringify(overview)}\n`);
  await writeFile(path.join(outDir, "data", "holders.json"), `${JSON.stringify(holders)}\n`);
  await writeFile(path.join(outDir, "data", "funders.json"), `${JSON.stringify(funders)}\n`);
  await writeFile(path.join(outDir, "data", "funder-list.json"), `${JSON.stringify(funderList)}\n`);
  await writeFile(path.join(outDir, ".nojekyll"), "");
}

async function enrichMissingFunders(ledger) {
  const mints = Object.values(ledger.state.db.mints);
  const pending = new Map();
  for (const mint of mints) {
    const parts = splitInscriptionId(mint.id);
    if (!parts) continue;
    if ("funder" in mint) continue;
    if (!pending.has(parts.txid)) pending.set(parts.txid, []);
    pending.get(parts.txid).push(mint);
  }
  if (!pending.size) return { pending: 0, attributed: 0 };
  const { createMempool } = await import("../src/mempool.js");
  const { funderFromPreviousTxs, previousTxidsOf } = await import("../src/funder.js");
  const mempool = createMempool(path.join(ROOT, "data", "cache"));
  console.log(`export enrich funders for ${pending.size} mint txs`);
  let attributed = 0;
  let done = 0;
  const txids = [...pending.keys()];
  let cursor = 0;
  async function worker() {
    while (cursor < txids.length) {
      const txid = txids[cursor++];
      const group = pending.get(txid);
      try {
        const tx = await mempool.getTx(txid);
        const prevIds = previousTxidsOf(tx);
        const prevTxs = [];
        for (const prevId of prevIds) prevTxs.push(await mempool.getTx(prevId));
        const funder = funderFromPreviousTxs(prevTxs);
        for (const mint of group) mint.funder = funder;
        if (funder) attributed += 1;
      } catch (error) {
        console.error(`export funder ${txid.slice(0, 12)}… ${error.message}`);
        for (const mint of group) mint.funder = null;
      }
      done += 1;
      if (done % 100 === 0 || done === txids.length) console.log(`export funders ${done}/${txids.length}`);
    }
  }
  await Promise.all(Array.from({ length: 4 }, () => worker()));
  return { pending: pending.size, attributed };
}

export async function exportStatic(ledger, outDir = path.join(ROOT, "site")) {
  const enrich = await enrichMissingFunders(ledger);
  const overview = buildOverview(ledger);
  overview.funderEnrich = enrich;
  const holders = buildHolders(ledger);
  const funders = buildFunders(ledger);
  const funderList = buildFunderList(ledger);
  overview.funderListCount = funderList.rows.length;
  overview.unattributed = {
    count: funderList.unattributedCount,
    amt: funderList.unattributedAmt,
  };
  await writeSite(outDir, overview, holders, funders, funderList);
  return {
    outDir,
    overview: {
      count: overview.count,
      minted: overview.minted,
      progress: overview.progress,
      scannedHeight: overview.scannedHeight,
      lastBlockTimeText: overview.lastBlockTimeText,
      addressReady: overview.addressReady,
      holdersUpdatedText: overview.holdersUpdatedText,
      holderAddresses: Object.keys(holders).length,
      funderAddresses: funderList.rows.length,
      unattributed: overview.unattributed,
      funderTxDone: overview.funderTxDone,
      funderTxTotal: overview.funderTxTotal,
      funderEnrich: enrich,
    },
  };
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) {
  const { openLedger } = await import("../src/indexer.js");
  const ledger = await openLedger({ autostart: false });
  const result = await exportStatic(ledger);
  console.log(JSON.stringify(result.overview));
  process.exit(0);
}

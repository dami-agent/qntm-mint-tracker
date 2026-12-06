import { cp, mkdir, writeFile } from "node:fs/promises";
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

export async function writeSite(outDir, overview, holders) {
  await mkdir(path.join(outDir, "data"), { recursive: true });
  for (const name of ["index.html", "app.js", "styles.css"]) {
    await cp(path.join(ROOT, "public", name), path.join(outDir, name));
  }
  await writeFile(path.join(outDir, "data", "overview.json"), `${JSON.stringify(overview)}\n`);
  await writeFile(path.join(outDir, "data", "holders.json"), `${JSON.stringify(holders)}\n`);
  await writeFile(path.join(outDir, ".nojekyll"), "");
}

export async function exportStatic(ledger, outDir = path.join(ROOT, "site")) {
  const overview = buildOverview(ledger);
  const holders = buildHolders(ledger);
  await writeSite(outDir, overview, holders);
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

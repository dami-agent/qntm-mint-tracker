import { readFile } from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { openLedger } from "../src/indexer.js";
import { PROTOCOL } from "../src/protocol.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const outDir = process.env.SITE_DIR || path.join(ROOT, "site");

async function vaultStillOpen() {
  if (PROTOCOL.frozen) return false;
  if (!PROTOCOL.scanWhileVaultOpen) return !PROTOCOL.frozen;
  const candidates = [
    path.join(outDir, "data", "modes", "reveal", "overview.json"),
    path.join(ROOT, "site", "data", "modes", "reveal", "overview.json"),
    path.join(outDir, "data", "overview.json"),
    path.join(ROOT, "site", "data", "modes", "vault", "overview.json"),
    path.join(ROOT, "site", "data", "modes", "morph", "overview.json"),
  ];
  for (const file of candidates) {
    try {
      const overview = JSON.parse(await readFile(file, "utf8"));
      if (typeof overview.minted === "number") {
        return overview.minted < PROTOCOL.max && overview.stillMinting !== false;
      }
    } catch {
      // try next
    }
  }
  // No prior vault overview: keep scanning.
  return true;
}

const ledger = await openLedger({ autostart: false });
let scanError = null;
const shouldScan = await vaultStillOpen();

if (!shouldScan) {
  console.log("skip block scan: vault mode capped or PROTOCOL.frozen");
} else {
  try {
    console.log("scan-once: incremental new blocks after last height, then holder refresh");
    await ledger.runOnce();
  } catch (error) {
    scanError = error;
    console.error(`scan-once failed: ${error.message}`);
  }
}

await ledger.flush();

const dualCode = await new Promise((resolve) => {
  const child = spawn(process.execPath, ["scripts/build-dual-export.js"], {
    cwd: ROOT,
    stdio: "inherit",
    env: { ...process.env, SITE_DIR: outDir },
  });
  child.on("exit", (code) => resolve(code ?? 1));
});

console.log(
  JSON.stringify({
    frozen: Boolean(PROTOCOL.frozen),
    shouldScan,
    scannedHeight: ledger.state.db.scannedHeight,
    dualExportExit: dualCode,
    scanError: scanError ? scanError.message : null,
  }),
);
process.exit(dualCode === 0 && !scanError ? 0 : 1);

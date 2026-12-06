import path from "node:path";
import { exportStatic } from "./export-static.js";
import { openLedger } from "../src/indexer.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const outDir = process.env.SITE_DIR || path.join(ROOT, "site");

const ledger = await openLedger({ autostart: false });
let scanError = null;
try {
  await ledger.runOnce();
} catch (error) {
  scanError = error;
  console.error(`scan-once failed: ${error.message}`);
}

const result = await exportStatic(ledger, outDir);
await ledger.flush();
console.log(JSON.stringify({ ...result.overview, scanError: scanError ? scanError.message : null }));

// Always leave a publishable site if we have a ledger snapshot.
// Non-zero only when export itself failed (would have thrown above).
process.exit(0);

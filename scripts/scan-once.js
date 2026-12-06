import path from "node:path";
import { exportStatic } from "./export-static.js";
import { openLedger } from "../src/indexer.js";
import { PROTOCOL } from "../src/protocol.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const outDir = process.env.SITE_DIR || path.join(ROOT, "site");

const ledger = await openLedger({ autostart: false });
let scanError = null;

if (PROTOCOL.frozen) {
  console.log("PROTOCOL.frozen=true: skip block scan and holder refresh; export frozen snapshot only");
} else {
  try {
    await ledger.runOnce();
  } catch (error) {
    scanError = error;
    console.error(`scan-once failed: ${error.message}`);
  }
}

const result = await exportStatic(ledger, outDir);
await ledger.flush();
console.log(JSON.stringify({ ...result.overview, frozen: Boolean(PROTOCOL.frozen), scanError: scanError ? scanError.message : null }));
process.exit(0);

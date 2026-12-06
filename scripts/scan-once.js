import path from "node:path";
import { exportStatic } from "./export-static.js";
import { openLedger } from "../src/indexer.js";
import { PROTOCOL } from "../src/protocol.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const outDir = process.env.SITE_DIR || path.join(ROOT, "site");

const ledger = await openLedger({ autostart: false });
let scanError = null;

if (PROTOCOL.frozen) {
  console.log("PROTOCOL.frozen=true: skip block scan; build dual-mode frozen snapshot");
  await ledger.flush();
  const { spawn } = await import("node:child_process");
  const code = await new Promise((resolve) => {
    const child = spawn(process.execPath, ["scripts/build-dual-export.js"], {
      cwd: ROOT,
      stdio: "inherit",
      env: { ...process.env, SITE_DIR: outDir },
    });
    child.on("exit", (c) => resolve(c ?? 1));
  });
  console.log(JSON.stringify({ frozen: true, dualExportExit: code, scanError: null }));
  process.exit(code === 0 ? 0 : 1);
}

try {
  await ledger.runOnce();
} catch (error) {
  scanError = error;
  console.error(`scan-once failed: ${error.message}`);
}
const result = await exportStatic(ledger, outDir);
await ledger.flush();
console.log(JSON.stringify({ ...result.overview, frozen: Boolean(PROTOCOL.frozen), scanError: scanError ? scanError.message : null }));
process.exit(0);

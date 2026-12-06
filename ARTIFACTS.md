# qntm mint tracker — resume package

Snapshot taken from the running indexer on 2026-12-06. Unpack and start; the saved index resumes at the last completed block. It does not rescan from genesis.

## Start

Requires Node.js 22 or newer. There are no npm dependencies.

```bash
tar -xzf qntm-mint-tracker.tgz
cd qntm-mint-tracker
node src/server.js
```

Listen address: `127.0.0.1:8787` (override with `HOST` and `PORT`).

```bash
HOST=0.0.0.0 PORT=8787 node src/server.js
```

Open `http://127.0.0.1:8787`. The page is Chinese, read-only, and does not connect a wallet.

Tests, optional: `node --test`

## Data files

All paths are relative to the unpacked directory.

| Path | Role |
| --- | --- |
| `data/db.json` | Mint index, current holder, satpoint, scanned height, holder-refresh time |
| `data/status.json` | Last written public status |
| `data/seed.json` | Baseline snapshot (blocks 978866–978969, 5,484 mints) |
| `data/cache/` | Cached mempool.space transaction JSON (3,543 files in this snapshot) |

On startup the process loads `data/db.json` and continues from `scannedHeight`. New confirmed blocks are fetched only above that height.

## This snapshot

- Last scanned height: **978972**
- Block time: **2026-12-06 12:56:29** Asia/Shanghai
- Valid mints: **8,881**
- Total amt: **8,881,000** / 21,000,000 (**42.29%**), still minting
- Address index: ready (3,543 reveal transactions resolved)
- Holders last fully updated: **2026-12-06 12:55:59** Asia/Shanghai
- Scan of block 978972 finished: **2026-12-06 13:40:32** Asia/Shanghai

A holder refresh was in progress on the source machine when this archive was cut, so holder rows match the last completed refresh above. The next run recomputes current holders before serving a new refresh time.

## 5-minute cycle

Starting `node src/server.js` starts the cycle. No cron entry is required.

Each cycle:

1. Reads the chain tip and scans only confirmed blocks after `data/db.json` → `scannedHeight`.
2. Counts a mint only when the inscription body is one JSON object with `p=qbrc-20`, `op=mint`, `tick=qntm`, and `amt` a positive integer string up to 1000.
3. Refreshes every indexed inscription’s current output. A confirmed spend moves the balance from the old address to the new unspent output. An unconfirmed spend does not.

The next cycle is armed for 5 minutes after the previous one starts (`cycleMinutes` is 5). Overlapping runs are skipped.

#!/usr/bin/env python3
"""Classify qntm P2WSH mints: confirmed PQSB / burned / schrodinger (commit–reveal)."""
from __future__ import annotations

import hashlib
import json
import sys
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools" / "pqsb"))
from qsb2.scan import Catalogue  # noqa: E402

CACHE = ROOT / "data" / "cache"
OUTSPEND_CACHE = ROOT / "data" / "outspend-cache.json"
CANDIDATES = ROOT / "data" / "mint-candidates.json"
REVEAL_PATH = ROOT / "data" / "reveal-status.json"
ESPRESSO = ROOT / "data" / "pqsb-explorer-index.json"
UA = "qntm-mint-tracker/0.1 (personal read-only ledger)"
BASE = "https://mempool.space/api"


def get_json(url: str, retries: int = 6):
    last = None
    for attempt in range(retries):
        try:
            req = urllib.request.Request(url, headers={"user-agent": UA, "accept": "application/json"})
            with urllib.request.urlopen(req, timeout=45) as resp:
                return json.load(resp)
        except Exception as e:  # noqa: BLE001
            last = e
            time.sleep(min(8, 0.5 * 2**attempt))
    raise last  # type: ignore[misc]


def load_tx(txid: str):
    fp = CACHE / f"{txid}.json"
    if fp.exists():
        return json.loads(fp.read_text())
    tx = get_json(f"{BASE}/tx/{txid}")
    fp.write_text(json.dumps(tx))
    return tx


def main():
    cat = Catalogue()
    known = {f.name for f in cat.families if f.mode == "segwit" and f.name != "unknown"}
    cand = json.loads(CANDIDATES.read_text())
    rows = cand["rows"]
    espresso = json.loads(ESPRESSO.read_text()) if ESPRESSO.exists() else {"entries": []}

    sha_layout = {}
    funding_sha = {}
    for e in espresso.get("entries") or []:
        if e.get("kind") == "spend" and e.get("mode") == "segwit" and e.get("script_sha256"):
            sha_layout[e["script_sha256"]] = {
                "layout": e.get("layout"),
                "level": e.get("level"),
                "ok": e.get("ok"),
                "spendTxid": e.get("txid"),
                "source": "espresso-index",
            }
            fund = e.get("funding") or {}
            if fund.get("txid") is not None and fund.get("vout") is not None:
                funding_sha[f"{fund['txid']}:{fund['vout']}"] = e["script_sha256"]

    p2wsh_rows = [r for r in rows if r.get("genesisType") in ("v0_p2wsh", "p2wsh") and r.get("genesis") and r.get("genesisOutpoint")]
    outpoints = sorted({r["genesisOutpoint"] for r in p2wsh_rows})
    print(f"p2wsh rows {len(p2wsh_rows)} unique outpoints {len(outpoints)}", flush=True)

    outspend_cache = json.loads(OUTSPEND_CACHE.read_text()) if OUTSPEND_CACHE.exists() else {}
    pending = [op for op in outpoints if op not in outspend_cache]
    print(f"outspend cache hit {len(outpoints)-len(pending)} miss {len(pending)}", flush=True)

    def fetch_outspend(op: str):
        txid, vout = op.split(":")
        return op, get_json(f"{BASE}/tx/{txid}/outspend/{vout}")

    done = 0
    with ThreadPoolExecutor(max_workers=14) as pool:
        futs = [pool.submit(fetch_outspend, op) for op in pending]
        for fut in as_completed(futs):
            op, data = fut.result()
            outspend_cache[op] = data
            done += 1
            if done % 300 == 0 or done == len(pending):
                print(f"outspend {done}/{len(pending)}", flush=True)
                OUTSPEND_CACHE.write_text(json.dumps(outspend_cache))
    OUTSPEND_CACHE.write_text(json.dumps(outspend_cache))

    addr_reveal = {}
    script_cache = {}

    def is_pqsb_layout(layout: str | None) -> bool:
        return bool(layout) and layout != "unknown" and layout in known

    def classify_script_hex(script_hex: str):
        if script_hex in script_cache:
            return script_cache[script_hex]
        script = bytes.fromhex(script_hex)
        sha = hashlib.sha256(script).hexdigest()
        if sha in sha_layout:
            info = dict(sha_layout[sha])
            info["scriptSha256"] = sha
            info["pqsb"] = is_pqsb_layout(info.get("layout"))
            script_cache[script_hex] = info
            return info
        cls = cat.classify(script, "segwit")
        layout = cls.get("layout") if cls else None
        info = {
            "layout": layout,
            "level": cls.get("level") if cls else None,
            "ok": bool(cls and layout and layout != "unknown"),
            "scriptSha256": sha,
            "pqsb": is_pqsb_layout(layout),
            "source": "qsb2.catalogue",
        }
        script_cache[script_hex] = info
        return info

    for op, sha in funding_sha.items():
        txid, vout_s = op.split(":")
        try:
            tx = load_tx(txid)
            addr = tx["vout"][int(vout_s)].get("scriptpubkey_address")
        except Exception:
            continue
        if not addr:
            continue
        info = dict(sha_layout.get(sha) or {})
        info["scriptSha256"] = sha
        info["pqsb"] = is_pqsb_layout(info.get("layout"))
        info["source"] = "espresso-funding"
        addr_reveal[addr] = {
            "status": "confirmed" if info["pqsb"] else "burned",
            "reveal": info,
            "viaOutpoint": op,
        }

    spent_ops = [op for op in outpoints if (outspend_cache.get(op) or {}).get("spent")]
    print(f"espresso addr reveals {len(addr_reveal)}; spent mint outpoints {len(spent_ops)}", flush=True)

    def reveal_from_outspend(op: str):
        sp = outspend_cache[op]
        if not sp.get("spent"):
            return None
        stxid, vin = sp.get("txid"), sp.get("vin")
        if stxid is None:
            return None
        stx = load_tx(stxid)
        wit = (stx["vin"][vin].get("witness") or [])
        if not wit:
            return {"status": "burned", "reveal": {"pqsb": False, "reason": "no_witness", "spendTxid": stxid}, "viaOutpoint": op}
        info = classify_script_hex(wit[-1])
        info["spendTxid"] = stxid
        info["spendVin"] = vin
        return {"status": "confirmed" if info.get("pqsb") else "burned", "reveal": info, "viaOutpoint": op}

    done = 0
    with ThreadPoolExecutor(max_workers=10) as pool:
        futs = {pool.submit(reveal_from_outspend, op): op for op in spent_ops}
        for fut in as_completed(futs):
            op = futs[fut]
            try:
                result = fut.result()
            except Exception as e:  # noqa: BLE001
                print(f"reveal fail {op} {e}", flush=True)
                continue
            done += 1
            if done % 100 == 0 or done == len(spent_ops):
                print(f"reveal classify {done}/{len(spent_ops)}", flush=True)
            if not result:
                continue
            txid, vout_s = op.split(":")
            addr = load_tx(txid)["vout"][int(vout_s)].get("scriptpubkey_address")
            if not addr:
                continue
            prev = addr_reveal.get(addr)
            if not prev or (prev["status"] != "confirmed" and result["status"] == "confirmed"):
                addr_reveal[addr] = result

    inscriptions = {}
    counts = {"confirmed": 0, "burned": 0, "schrodinger": 0, "not_p2wsh": 0}
    amt = {"confirmed": 0, "burned": 0, "schrodinger": 0}
    for row in rows:
        if row.get("genesisType") not in ("v0_p2wsh", "p2wsh") or not row.get("genesis"):
            inscriptions[row["id"]] = {"status": "not_p2wsh"}
            counts["not_p2wsh"] += 1
            continue
        rev = addr_reveal.get(row["genesis"])
        if rev:
            st = rev["status"]
            inscriptions[row["id"]] = {
                "status": st,
                "address": row["genesis"],
                "genesisOutpoint": row["genesisOutpoint"],
                "reveal": rev.get("reveal"),
                "viaOutpoint": rev.get("viaOutpoint"),
            }
        else:
            st = "schrodinger"
            inscriptions[row["id"]] = {
                "status": st,
                "address": row["genesis"],
                "genesisOutpoint": row["genesisOutpoint"],
            }
        counts[st] += 1
        amt[st] = amt.get(st, 0) + int(row.get("amt") or 0)

    samples = []
    for prefer in ("confirmed", "burned"):
        for addr, rev in addr_reveal.items():
            if rev["status"] != prefer:
                continue
            samples.append({"address": addr, "status": rev["status"], "reveal": rev.get("reveal"), "viaOutpoint": rev.get("viaOutpoint")})
            if sum(1 for s in samples if s["status"] == prefer) >= 3:
                break

    out = {
        "updatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "rule": "commit-reveal P2WSH; first spend reveals witness script; official PQSB segwit layouts=confirmed; else burned; unspent=schrodinger; address-level after any reveal",
        "catalogueSegwit": sorted(known),
        "counts": counts,
        "amounts": amt,
        "addressReveals": len(addr_reveal),
        "espressoTip": (espresso.get("tip") or {}).get("height"),
        "samples": samples,
        "inscriptions": inscriptions,
        "addrReveal": addr_reveal,
    }
    REVEAL_PATH.write_text(json.dumps(out))
    print(json.dumps({"wrote": str(REVEAL_PATH), "counts": counts, "amounts": amt, "addressReveals": len(addr_reveal)}, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()

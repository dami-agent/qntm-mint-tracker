import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { normalizeBtcAddress } from "../src/address.js";
import { parseTx } from "../src/block.js";
import { PROTOCOL } from "../src/protocol.js";
import { locateInscriptions, nextSatpoint } from "../src/sat.js";
import { formatShanghai } from "../src/time.js";
import { classifyContent } from "../src/validate.js";
import { funderFromPreviousTxs, previousTxidsOf } from "../src/funder.js";
import { buildFunderList } from "../scripts/export-static.js";
import { countGenesisOutpoints, vaultMorphology } from "../src/vault.js";

const root = path.resolve(import.meta.dirname, "..");
const reveal = JSON.parse(readFileSync(path.join(root, "test/fixtures/reveal-4.json"), "utf8"));

test("shanghai time matches the known first mint", () => {
  assert.equal(formatShanghai(1796465978), "2026-12-05 18:19:38");
  assert.equal(formatShanghai(1796529604), "2026-12-06 12:00:04");
});

test("baseline seed is the confirmed 5484 mints", () => {
  const seed = JSON.parse(readFileSync(path.join(root, "data/seed.json"), "utf8"));
  assert.equal(seed.mints.length, 5484);
  assert.equal(seed.tip, PROTOCOL.baselineTip);
  assert.ok(seed.mints.every((mint) => mint.amt === 1000));
  const first = seed.mints.find((mint) => mint.id === PROTOCOL.firstMintId);
  assert.equal(first.num, PROTOCOL.firstMintNumber);
  assert.equal(first.height, PROTOCOL.firstMintHeight);
  assert.equal(first.ts, 1796465978);
  const excluded = new Set(seed.excluded.map((item) => item.id));
  assert.equal(excluded.size, 2);
  assert.equal(seed.mints.some((mint) => excluded.has(mint.id)), false);
});

test("mint content rules match the scan", () => {
  const valid = '{\n  "p": "qbrc-20",\n  "op": "mint",\n  "tick": "qntm",\n  "amt": "1000"\n}\n';
  assert.deepEqual(classifyContent(valid), { kind: "mint", amt: 1000 });
  const doubled = '{"p":"qbrc-20","op":"mint","tick":"qntm","amt":"1000"}{"p":"qbrc-20","op":"mint","tick":"qntm","amt":"1000"}';
  assert.equal(classifyContent(doubled).kind, "excluded");
  const prefixed = 'json\n{\n  "p": "qbrc-20",\n  "op": "mint",\n  "tick": "qntm",\n  "amt": "1000"\n}';
  assert.equal(classifyContent(prefixed).kind, "excluded");
  assert.equal(classifyContent("<!doctype html><html></html>").kind, "ignore");
  assert.equal(classifyContent('{"p":"qbrc-20","op":"mint","tick":"qntm","amt":"1001"}').kind, "excluded");
  assert.equal(classifyContent('{"p":"brc-20","op":"mint","tick":"qntm","amt":"1000"}').kind, "ignore");
});

test("accepts common mainnet addresses and rejects junk", () => {
  assert.equal(
    normalizeBtcAddress("bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4"),
    "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
  );
  assert.equal(
    normalizeBtcAddress("BC1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4"),
    "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
  );
  assert.equal(
    normalizeBtcAddress("bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0"),
    "bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0",
  );
  assert.equal(normalizeBtcAddress("1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa"), "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa");
  assert.equal(normalizeBtcAddress("3D2oetdNuZUqQHPJmcMDDHYoqkyNVsFk9r"), "3D2oetdNuZUqQHPJmcMDDHYoqkyNVsFk9r");
  assert.equal(normalizeBtcAddress("bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t5"), null);
  assert.equal(normalizeBtcAddress("not an address"), null);
  assert.equal(normalizeBtcAddress("bc1q5yx6hkc7rc7j7rmvx44fkgfe835vjn3556agprxugukmle33g56qnj2pwm"), "bc1q5yx6hkc7rc7j7rmvx44fkgfe835vjn3556agprxugukmle33g56qnj2pwm");
});

test("reveal transaction places four mints on four outputs", () => {
  const located = locateInscriptions(reveal);
  assert.equal(located.length, 4);
  assert.deepEqual(
    located.map((item) => item.vout),
    [0, 1, 2, 3],
  );
  assert.deepEqual(
    located.map((item) => item.address),
    [
      "bc1q5yx6hkc7rc7j7rmvx44fkgfe835vjn3556agprxugukmle33g56qnj2pwm",
      "bc1q4d3l662uhvw0tq6fy7z5w7qny2kzlelvkz6vhaq6mpvpzugxlrmqxveay7",
      "bc1q5zj7d8f2rl3wtwjn93pfv80u59fadhcly09yudcv9awwky88z5hqyn2kpc",
      "bc1qp49dy6t9v3hnh8n0g9gv2a29w53q8ypxpszxx55emlel52l0ujasukewuh",
    ],
  );
  for (const item of located) {
    assert.equal(classifyContent(item.body).amt, 1000);
    assert.equal(item.offset, 0);
  }
});

test("raw transaction id matches the reveal", () => {
  const raw = Buffer.from(readFileSync(path.join(root, "test/fixtures/reveal-4.hex"), "utf8").trim(), "hex");
  const parsed = parseTx(raw);
  assert.equal(parsed.offset, raw.length);
  assert.equal(parsed.tx.txid, reveal.txid);
  assert.equal(parsed.tx.vout.length, 4);
  assert.equal(parsed.tx.vout[0].value, 5000);
  assert.equal(parsed.tx.vin[0].witness.length, 3);
});

test("sat follows an input offset onto the matching output", () => {
  const tx = {
    vin: [
      { prevout: { value: 1000 } },
      { prevout: { value: 5000 } },
    ],
    vout: [
      { value: 2000, scriptpubkey_address: "bc1qaaa", scriptpubkey_type: "v0_p2wpkh" },
      { value: 3000, scriptpubkey_address: "bc1qbbb", scriptpubkey_type: "v0_p2wpkh" },
    ],
  };
  const spot = nextSatpoint(tx, 1, 1500);
  assert.equal(spot.vout, 1);
  assert.equal(spot.offset, 500);
  assert.equal(spot.address, "bc1qbbb");
});

test("payment hop with a single payer attributes that funder", () => {
  const funder = funderFromPreviousTxs([
    {
      vin: [
        { prevout: { scriptpubkey_address: "bc1p947jkzsmdv200p3c2ssvsq9ktflytm6pjqhzx9nt9j3frtwqn40q30w4dz" } },
      ],
    },
  ]);
  assert.equal(funder, "bc1p947jkzsmdv200p3c2ssvsq9ktflytm6pjqhzx9nt9j3frtwqn40q30w4dz");
});

test("mixed payers in one previous tx are not attributed", () => {
  assert.equal(
    funderFromPreviousTxs([
      {
        vin: [
          { prevout: { scriptpubkey_address: "bc1qpayerone000000000000000000000000000000000" } },
          { prevout: { scriptpubkey_address: "bc1qpayertwo000000000000000000000000000000000" } },
        ],
      },
    ]),
    null,
  );
});

test("different payers across mint inputs are not merged", () => {
  assert.equal(
    funderFromPreviousTxs([
      { vin: [{ prevout: { scriptpubkey_address: "bc1qaaa" } }] },
      { vin: [{ prevout: { scriptpubkey_address: "bc1qbbb" } }] },
    ]),
    null,
  );
});

test("previous txids are unique and ordered", () => {
  assert.deepEqual(
    previousTxidsOf({
      vin: [{ txid: "aa" }, { txid: "bb" }, { txid: "aa" }, {}],
    }),
    ["aa", "bb"],
  );
});


test("funder list sorts by merged balance then address and skips unattributed", () => {
  const ledger = {
    state: {
      db: {
        mints: {
          a: { id: "a", amt: 1000, funder: "bc1qbbb", ownerKind: "current", owner: "bc1qdest1" },
          b: { id: "b", amt: 2000, funder: "bc1qaaa", ownerKind: "current", owner: "bc1qdest2" },
          c: { id: "c", amt: 2000, funder: "bc1qaaa", ownerKind: "current", owner: "bc1qdest3" },
          d: { id: "d", amt: 1000, funder: null, ownerKind: "current", owner: "bc1qstranger" },
        },
      },
    },
  };
  const { rows, unattributedCount, unattributedAmt } = buildFunderList(ledger);
  assert.deepEqual(
    rows.map((row) => [row.address, row.balance, row.count, row.destinationCount]),
    [
      ["bc1qaaa", 4000, 2, 2],
      ["bc1qbbb", 1000, 1, 1],
    ],
  );
  assert.equal(unattributedCount, 1);
  assert.equal(unattributedAmt, 1000);
});


test("unique p2wsh UTXO counts as vault; multi-UTXO reuse and p2tr do not", () => {
  const rows = [
    { genesis: "bc1qaaa", genesisOutpoint: "aa:0" },
    { genesis: "bc1qbbb", genesisOutpoint: "bb:0" },
    { genesis: "bc1qbbb", genesisOutpoint: "bb:1" },
    { genesis: "bc1qccc", genesisOutpoint: "cc:0" },
    { genesis: "bc1qccc", genesisOutpoint: "cc:0" },
  ];
  const counts = countGenesisOutpoints(rows);
  assert.deepEqual(vaultMorphology("v0_p2wsh", "bc1qaaa", counts), { vault: true, reason: "unique_p2wsh_utxo" });
  assert.deepEqual(vaultMorphology("v0_p2wsh", "bc1qbbb", counts), { vault: false, reason: "reused_p2wsh" });
  assert.deepEqual(vaultMorphology("v0_p2wsh", "bc1qccc", counts), { vault: true, reason: "unique_p2wsh_utxo" });
  assert.deepEqual(vaultMorphology("v1_p2tr", "bc1qaaa", counts), { vault: false, reason: "not_p2wsh" });
});

/**
 * PQSB vault morphology for unspent outputs.
 *
 * Official SegWit PQSB locks are P2WSH scripts (~1.5–3.6 KB witness script with a
 * pool of HASH160 commitments). Until an output is spent, Bitcoin only publishes
 * the script hash — the redeem script is hidden — so an unspent vault cannot be
 * cryptographically proven from chain data alone. Espresso's explorer likewise
 * only records SegWit fundings after a spend reveals the script.
 *
 * Morphological rule used here (honest, not proof):
 *  - genesis output is native P2WSH (v0_p2wsh)
 *  - that P2WSH address is funded by exactly one distinct mint UTXO
 *    (txid:vout) in this snapshot — many inscriptions may share that one UTXO
 *    via ordinal pointers / sat offsets
 *
 * Rejects P2TR/P2WPKH destinations and P2WSH addresses that received mint
 * inscriptions across multiple distinct UTXOs (reused lock / not one-time).
 */

export function isP2wshType(type) {
  return type === "v0_p2wsh" || type === "p2wsh";
}

export function vaultMorphology(type, genesisAddress, addressOutpointCounts) {
  if (!genesisAddress || !isP2wshType(type)) {
    return { vault: false, reason: "not_p2wsh" };
  }
  const outs = addressOutpointCounts.get(genesisAddress);
  const n = outs instanceof Set ? outs.size : Number(outs) || 0;
  if (n !== 1) {
    return { vault: false, reason: "reused_p2wsh" };
  }
  return { vault: true, reason: "unique_p2wsh_utxo" };
}

/** @deprecated alias kept for older call sites that counted mint rows per address */
export function countGenesisAddresses(rows) {
  const counts = new Map();
  for (const row of rows) {
    if (!row?.genesis) continue;
    counts.set(row.genesis, (counts.get(row.genesis) || 0) + 1);
  }
  return counts;
}

/** Map genesis address -> Set of distinct mint genesis outpoints (txid:vout). */
export function countGenesisOutpoints(rows) {
  const counts = new Map();
  for (const row of rows) {
    if (!row?.genesis || !row?.genesisOutpoint) continue;
    let set = counts.get(row.genesis);
    if (!set) {
      set = new Set();
      counts.set(row.genesis, set);
    }
    set.add(row.genesisOutpoint);
  }
  return counts;
}

export const VAULT_RULE_TEXT =
  "铸造时铭文落在原生 P2WSH（bc1q…）输出，且该地址在本快照里只对应一个独立铸造 UTXO（txid:vout）。同一 UTXO 内用 pointer / 聪偏移打多张仍计入；同一地址若另有别的铸造 UTXO 则整组不算一次性金库形态。未花费前链上看不到锁定脚本，无法 100% 证实为 PQSB。";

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
 *  - that P2WSH address is the genesis of exactly one counted mint
 *    (one-time vault / unique lock script usage)
 *
 * Rejects P2TR/P2WPKH destinations and heavily reused P2WSH addresses that share
 * one script hash across many mint UTXOs (not one-time PQSB practice).
 */

export function isP2wshType(type) {
  return type === "v0_p2wsh" || type === "p2wsh";
}

export function vaultMorphology(type, genesisAddress, addressCounts) {
  if (!genesisAddress || !isP2wshType(type)) {
    return { vault: false, reason: "not_p2wsh" };
  }
  const count = addressCounts.get(genesisAddress) || 0;
  if (count !== 1) {
    return { vault: false, reason: "reused_p2wsh" };
  }
  return { vault: true, reason: "unique_p2wsh" };
}

export function countGenesisAddresses(rows) {
  const counts = new Map();
  for (const row of rows) {
    if (!row?.genesis) continue;
    counts.set(row.genesis, (counts.get(row.genesis) || 0) + 1);
  }
  return counts;
}

export const VAULT_RULE_TEXT =
  "铸造时铭文落在原生 P2WSH（bc1q…）输出，且该地址在本快照里只作为一笔有效 mint 的首次接收地址（一次性金库形态）。未花费前链上看不到锁定脚本，无法 100% 证实为 PQSB；官方 explorer 也只在花费后确认 SegWit 金库。";

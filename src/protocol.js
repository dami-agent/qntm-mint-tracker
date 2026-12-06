export const PROTOCOL = {
  p: "qbrc-20",
  op: "mint",
  tick: "qntm",
  max: 21_000_000,
  lim: 1000,
  dec: 18,
  deployTxid: "977d219e70bf29a8e309e64204b2bf3e0011b8ba98f80a90d002b21b79336335",
  deployInscription: "977d219e70bf29a8e309e64204b2bf3e0011b8ba98f80a90d002b21b79336335i0",
  deployNumber: 128127669,
  deployHeight: 978866,
  deployTime: "2026-12-05 17:56:02",
  firstMintId: "364fd73aff3f66563378f59241d159fabad2e5384e9c228a5d215d12d0cf4fb8i0",
  firstMintNumber: 128127710,
  firstMintHeight: 978868,
  firstMintTime: "2026-12-05 18:19:38",
  baselineTip: 978969,
  baselineCutoff: "2026-12-06 12:26:52",
  checkpointHeight: 978970,
  checkpointTime: "2026-12-06 12:28:53",
  cycleMs: 5 * 60 * 1000,
  /**
   * When false, Actions/local scan-once keeps reading new blocks about every 5 minutes
   * until the PQSB-vault mode supply reaches max. The all-valid-mint mode stays capped.
   */
  frozen: false,
  /** Keep scanning new blocks while vault-mode supply is below max. */
  scanWhileVaultOpen: true,
};

export function splitInscriptionId(id) {
  const match = /^([0-9a-f]{64})i(\d+)$/.exec(id);
  if (!match) return null;
  return { txid: match[1], index: Number(match[2]) };
}

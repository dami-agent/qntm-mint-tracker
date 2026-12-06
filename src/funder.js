/**
 * Attribute a mint transaction to a single payment-address funder when the
 * link is unambiguous.
 *
 * Rule: each mint input spends a previous output. Look at that previous tx's
 * input addresses (the payer), not the intermediate service output and not
 * change outputs. If every funding previous-tx resolves to the same single
 * payer address, that address funded the mint outputs. If any previous tx has
 * multiple distinct input addresses, or different mint inputs point at
 * different payers, return null — do not merge strangers.
 */
export function funderFromPreviousTxs(prevTxs) {
  if (!Array.isArray(prevTxs) || prevTxs.length === 0) return null;
  const payers = new Set();
  for (const prev of prevTxs) {
    if (!prev?.vin?.length) return null;
    const local = new Set();
    for (const vin of prev.vin) {
      const address = vin?.prevout?.scriptpubkey_address;
      if (address) local.add(address);
    }
    if (local.size !== 1) return null;
    for (const address of local) payers.add(address);
  }
  if (payers.size !== 1) return null;
  return [...payers][0];
}

export function previousTxidsOf(tx) {
  const ids = [];
  const seen = new Set();
  for (const vin of tx?.vin || []) {
    const txid = vin?.txid;
    if (!txid || seen.has(txid)) continue;
    seen.add(txid);
    ids.push(txid);
  }
  return ids;
}

import { tapscriptFromWitness } from "./script.js";
import { envelopesFromScript, bodyText } from "./envelope.js";

export function inputValue(vin) {
  if (!vin || vin.is_coinbase) return null;
  const value = vin.prevout?.value;
  if (!Number.isInteger(value) || value < 0) return null;
  return value;
}

export function locateOutput(vouts, sat) {
  let start = 0;
  for (let vout = 0; vout < vouts.length; vout++) {
    const value = vouts[vout].value;
    const end = start + value;
    if (sat < end) {
      const type = vouts[vout].scriptpubkey_type || "";
      const script = vouts[vout].scriptpubkey || "";
      return {
        vout,
        offset: sat - start,
        address: vouts[vout].scriptpubkey_address || null,
        opReturn: type === "op_return" || script.startsWith("6a"),
        inFee: false,
      };
    }
    start = end;
  }
  return { vout: null, offset: null, address: null, opReturn: false, inFee: true };
}

// Mirrors ord: inscription iN follows envelope order. A pointer, when it lands
// inside the outputs, is an absolute sat offset across the whole transaction.
export function locateInscriptions(tx) {
  const totalOutput = tx.vout.reduce((sum, output) => sum + output.value, 0);
  const located = [];
  let totalInput = 0;
  let index = 0;
  for (const vin of tx.vin) {
    const value = inputValue(vin);
    const inputStart = totalInput;
    if (value != null) totalInput += value;
    const script = tapscriptFromWitness(vin.witness);
    if (!script) continue;
    for (const env of envelopesFromScript(script)) {
      let sat = inputStart;
      if (env.pointer != null && env.pointer < totalOutput) sat = env.pointer;
      const spot = value == null ? { vout: null, offset: null, address: null, opReturn: false, inFee: false, missingInput: true } : locateOutput(tx.vout, sat);
      located.push({
        index,
        sat,
        ...spot,
        contentType: env.contentType,
        body: bodyText(env.body),
      });
      index += 1;
    }
  }
  return located;
}

export function nextSatpoint(tx, vinIndex, offset) {
  let sat = offset;
  for (let i = 0; i < vinIndex; i++) {
    const value = inputValue(tx.vin[i]);
    if (value == null) return { vout: null, offset: null, address: null, opReturn: false, inFee: false, missingInput: true };
    sat += value;
  }
  return locateOutput(tx.vout, sat);
}

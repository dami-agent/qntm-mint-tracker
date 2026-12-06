"""Chain data from public Esplora APIs (mempool.space, blockstream.info) in place of one's own Bitcoin Core node, for
the explorer's scanner: `python3 -m qsb2 scan --source esplora`. Standard library only. docs/explorer.md has the setup.

The class Esplora answers the few RPC calls the scanner makes (getblockcount, getblockhash, getblockheader, getblock with
verbosity 1 and 3, getrawtransaction with verbosity 1 and 2, getbestblockhash, getblockchaininfo), built from raw data
that is checked here rather than taken on trust:

  the chain        the hash of the tip (the lowest tip of the sources) must be the same at every source (by default
                   two, run by different operators); the scan waits and retries while they differ, and stops if they
                   keep differing. The hashes below it are read by following each header's previous hash down from
                   that tip, each header checked as below: a block hash commits to every block before it, so every
                   source agrees on those too, with one request to the other sources per pass instead of one a block
  a block          the raw block's header hashes to that hash and meets the proof of work of its own `bits`, which on
                   mainnet must stand for at least 2^70 hashes; its transactions hash to the header's merkle root (no
                   duplicates); its witnesses hash to the coinbase's witness commitment; its height is the one in the
                   coinbase (BIP 34)
  a spent output   read from the raw transaction that made it, which must hash to its txid; its height must be the same
                   at every source, and the scanner then reads that block (checked as above) for the funding's details

What is left to trust: that the chain the sources agree on is Bitcoin's best valid chain. A source cannot change or hide
a transaction inside a block it serves, but sources that agree with each other could show a chain that is not the best
one. A node of one's own (the default source) checks that too.

Only blocks are read; unconfirmed transactions are not (`--mempool` needs a node). Each new block costs a few small
requests and one raw block of about 1.5 to 2 MB from the first source; each PQSB transaction a few more.
"""
import http.client
import json
import time
import urllib.error
import urllib.request
from decimal import Decimal

from .rpc import RPCError
from .script import sha256d
from .tx import read_varint, parse_tx

DEFAULT_URLS = ('https://mempool.space/api', 'https://blockstream.info/api')
MIN_WORK = {'main': 2 ** 70}          # a mainnet block today stands for about 2^79 hashes
LEGACY_SCRIPTSIG = 500                # an input with a scriptSig this long has its spent output read (a Legacy spend's
                                      # is 1,665 bytes at level 124; such inputs are rare in ordinary blocks)
MAX_PREV_FETCH = 50                   # a transaction's fee needs every input's spent output: read for up to this many
AGREE_TRIES, AGREE_WAIT = 6, 20       # sources that differ: retries, and seconds between them
CACHE = 4                             # raw blocks kept in memory
WALK = 5000                           # headers followed down from the tip at most; a lower height is asked of every source
GAP = 0.5                             # seconds at least between two requests to one source
TRIES = 8                             # attempts of one request; a rate limit (HTTP 429) waits Retry-After or longer


class Mismatch(ConnectionError):
    """The sources do not agree, or a source served data that fails its check."""


def target_of(bits):
    exp, mant = bits >> 24, bits & 0x7fffff
    return mant << (8 * (exp - 3)) if exp >= 3 else mant >> (8 * (3 - exp))


def check_header(hdr, want_hash, min_work=0):
    """hdr: 80 bytes. Raises Mismatch unless it hashes to want_hash and meets its target; returns (prev hash, time,
    merkle root)."""
    h = sha256d(hdr)
    if h[::-1].hex() != want_hash: raise Mismatch(f'a header does not hash to {want_hash}')
    bits = int.from_bytes(hdr[72:76], 'little')
    target = target_of(bits)
    if target <= 0 or int.from_bytes(h, 'little') > target: raise Mismatch(f'block {want_hash} does not meet its target')
    if (1 << 256) // (target + 1) < min_work: raise Mismatch(f'block {want_hash} has too little proof of work for this chain')
    return hdr[4:36][::-1].hex(), int.from_bytes(hdr[68:72], 'little'), hdr[36:68]


def merkle(hashes):
    if not hashes: return bytes(32)
    while len(hashes) > 1:
        if len(hashes) % 2: hashes = hashes + [hashes[-1]]
        hashes = [sha256d(hashes[i] + hashes[i + 1]) for i in range(0, len(hashes), 2)]
    return hashes[0]


class RawTx:
    """One transaction of a raw block, walked without building a Tx: offsets and lengths, for the pre-filter."""
    __slots__ = ('raw', 'seg', 'ins', 'outs', 'wits', 'txid_b', 'wtxid_b')

    def __init__(self, b, i):
        start = i; i += 4
        self.seg = b[i] == 0 and b[i + 1] == 1
        if self.seg: i += 2
        body = i
        n, i = read_varint(b, i)
        self.ins = []                                        # (prev txid, vout, scriptSig)
        for _ in range(n):
            txid, vout = b[i:i + 32][::-1].hex(), int.from_bytes(b[i + 32:i + 36], 'little'); i += 36
            ls, i = read_varint(b, i); self.ins.append((txid, vout, b[i:i + ls])); i += ls + 4
        n, i = read_varint(b, i)
        self.outs = []                                       # (value in sats, scriptPubKey)
        for _ in range(n):
            v = int.from_bytes(b[i:i + 8], 'little', signed=True); i += 8
            ls, i = read_varint(b, i); self.outs.append((v, b[i:i + ls])); i += ls
        body_end = i
        self.wits = []                                       # per input: (number of items, length of the last)
        if self.seg:
            for _ in self.ins:
                k, i = read_varint(b, i); last = 0
                for _ in range(k):
                    ls, i = read_varint(b, i); last = ls; i += ls
                self.wits.append((k, last))
        else:
            self.wits = [(0, 0)] * len(self.ins)
        i += 4
        self.raw = b[start:i]
        stripped = b[start:start + 4] + b[body:body_end] + b[i - 4:i]
        self.txid_b = sha256d(stripped)
        self.wtxid_b = sha256d(self.raw)

    def txid(self): return self.txid_b[::-1].hex()


def parse_block(raw):
    """(header, [RawTx]); raises Mismatch if the bytes are not one whole block."""
    try:
        n, i = read_varint(raw, 80)
        txs = []
        for _ in range(n):
            t = RawTx(raw, i); txs.append(t); i += len(t.raw)
    except (IndexError, ValueError) as e:
        raise Mismatch(f'a raw block does not parse: {e}') from None
    if i != len(raw): raise Mismatch('trailing bytes after a raw block')
    return raw[:80], txs


def check_block(raw, want_hash, min_work=0):
    """Checks a raw block (see the module's docstring); returns dict(prev, time, height, txs)."""
    hdr, txs = parse_block(raw)
    prev, t, root = check_header(hdr, want_hash, min_work)
    if not txs: raise Mismatch(f'block {want_hash} has no transactions')
    ids = [x.txid_b for x in txs]
    if len(set(ids)) != len(ids): raise Mismatch(f'block {want_hash} repeats a transaction')
    if merkle(ids) != root: raise Mismatch(f'the transactions of block {want_hash} do not hash to its merkle root')
    cb = txs[0]
    commit = None
    for _, spk in cb.outs:
        if len(spk) >= 38 and spk[:6] == bytes.fromhex('6a24aa21a9ed'): commit = spk[6:38]
    if commit is not None:
        w = parse_tx(cb.raw).inputs[0].witness
        if len(w) != 1 or len(w[0]) != 32: raise Mismatch(f'the coinbase of block {want_hash} has no witness reserved value')
        root_w = merkle([bytes(32)] + [x.wtxid_b for x in txs[1:]])
        if sha256d(root_w + w[0]) != commit: raise Mismatch(f'the witnesses of block {want_hash} do not hash to its commitment')
    elif any(x.seg for x in txs):
        raise Mismatch(f'block {want_hash} has witnesses and no witness commitment')
    ss = cb.ins[0][2]
    height = int.from_bytes(ss[1:1 + ss[0]], 'little') if ss and 1 <= ss[0] <= 8 else None
    return dict(prev=prev, time=t, height=height, txs=txs, hash=want_hash)


def btc(sats):
    return Decimal(sats) / Decimal(100_000_000)


class Esplora:
    """The scanner's RPC calls answered from Esplora APIs; see the module's docstring."""

    def __init__(self, urls=DEFAULT_URLS, chain='main', timeout=60, log=print, fetch=None, wait=AGREE_WAIT):
        self.urls = [u.rstrip('/') for u in urls]
        if not self.urls: raise SystemExit('--esplora-url: at least one source is needed')
        self.chain, self.timeout, self.log, self.wait = chain, timeout, log, wait
        self.min_work = MIN_WORK.get(chain, 0)
        self.fetch = fetch or self._http                     # fetch(k, path, binary) -> bytes or str; tests replace it
        self.blocks = {}                                     # hash: a checked block, the last CACHE
        self.prevs = {}                                      # txid: a Tx checked against its txid
        self.known_funding = lambda txid, vout: False         # set by the scanner: an output the index lists
        self.chain_hashes = {}                               # height: hash, on the chain down from the agreed tip
        self.anchor = None                                   # (height, hash) of the agreed tip
        self.last = [0.0] * len(self.urls)                   # the time of the last request to each source
        self.limited = set()                                 # sources that answered 429, logged once

    # ---- HTTP
    def _http(self, k, path, binary=False):
        url = self.urls[k] + path
        for attempt in range(TRIES):
            gap = self.last[k] + GAP - time.monotonic()
            if gap > 0: time.sleep(gap)
            self.last[k] = time.monotonic()
            req = urllib.request.Request(url, headers={'User-Agent': 'qsb2-scan'})
            wait = min(120, 2 ** attempt * 2)
            try:
                with urllib.request.urlopen(req, timeout=self.timeout) as r: data = r.read()
                return data if binary else data.decode().strip()
            except urllib.error.HTTPError as e:
                if e.code in (400, 404): raise LookupError(f'{url}: HTTP {e.code}') from None
                why = f'HTTP {e.code}'
                if e.code == 429:
                    try: wait = max(wait, min(300, int(e.headers.get('Retry-After') or 0)))
                    except ValueError: pass
                    if k not in self.limited:
                        self.limited.add(k); self.log(f'{self.urls[k]} limits the rate of requests (HTTP 429): waiting and retrying')
            except (urllib.error.URLError, http.client.HTTPException, OSError) as e:   # a refused, reset or cut-off transfer
                why = f'{type(e).__name__}: {getattr(e, "reason", e)}'[:200]
            if attempt + 1 < TRIES: time.sleep(wait)
        raise ConnectionError(f'no answer from {self.urls[k]} for {path}: {why}')

    def _all(self, path):
        return [self.fetch(k, path, False) for k in range(len(self.urls))]

    def _agreed(self, path, what):
        """The answer every source gives to `path`, retried while they differ."""
        for attempt in range(AGREE_TRIES):
            got = []
            for k in range(len(self.urls)):
                try: got.append(self.fetch(k, path, False))
                except LookupError: got.append(None)
            if got[0] is not None and all(g == got[0] for g in got): return got[0]
            if attempt + 1 < AGREE_TRIES:
                self.log(f'the sources differ on {what}; retrying in {self.wait} s'); time.sleep(self.wait)
        raise Mismatch(f'the sources keep differing on {what}: ' + ', '.join(f'{u}: {g}' for u, g in zip(self.urls, got)))

    # ---- checked data
    def block(self, hsh):
        if hsh not in self.blocks:
            last = None
            for k in range(len(self.urls)):                  # the first source, then the others if it fails
                try:
                    b = check_block(self.fetch(k, f'/block/{hsh}/raw', True), hsh, self.min_work); break
                except (Mismatch, ConnectionError, LookupError) as e:
                    last = e; self.log(f'block {hsh} from {self.urls[k]}: {e}')
            else:
                raise Mismatch(f'no source served block {hsh} that passes its checks: {last}')
            b['by_txid'] = {t.txid(): n for n, t in enumerate(b['txs'])}
            self.blocks[hsh] = b
            while len(self.blocks) > CACHE: self.blocks.pop(next(iter(self.blocks)))
        return self.blocks[hsh]

    def prev_tx(self, txid):
        if txid not in self.prevs:
            for k in range(len(self.urls)):
                try:
                    tx = parse_tx(bytes.fromhex(self.fetch(k, f'/tx/{txid}/hex', False)))
                except (LookupError, ConnectionError, ValueError, IndexError):
                    continue
                if tx.txid() == txid: break
                self.log(f'{self.urls[k]} served a transaction that does not hash to {txid}')
            else:
                raise Mismatch(f'no source served transaction {txid}')
            self.prevs[txid] = tx
            if len(self.prevs) > 2000: self.prevs.pop(next(iter(self.prevs)))
        return self.prevs[txid]

    def prevout(self, txid, vout, with_height=True):
        """dict(scriptPubKey={hex}, value in BTC, height), as getblock with verbosity 3 gives it."""
        tx = self.prev_tx(txid)
        if vout >= len(tx.outputs): raise Mismatch(f'{txid} has no output {vout}')
        value, spk = tx.outputs[vout]
        h = None
        if with_height:
            st = json.loads(self._agreed(f'/tx/{txid}/status', f'the block of {txid}'))
            h = st.get('block_height') if st.get('confirmed') else None
        return {'scriptPubKey': {'hex': spk.hex()}, 'value': btc(value), 'height': h}

    def fee(self, t):
        """The fee of a RawTx in BTC, or None when it has too many inputs to read."""
        if len({x[0] for x in t.ins}) > MAX_PREV_FETCH: return None
        try: spent = sum(self.prev_tx(txid).outputs[vout][0] for txid, vout, _ in t.ins)
        except (Mismatch, IndexError): return None
        return btc(spent - sum(v for v, _ in t.outs))

    # ---- the RPC calls
    def call(self, method, *p):
        m = getattr(self, 'rpc_' + method, None)
        if m is None: raise RPCError(method, -32601, f'{method} is not available from Esplora sources (it needs a node)')
        return m(*p)

    def batch(self, calls):
        raise RPCError('batch', -32601, 'not available from Esplora sources')

    def rpc_getblockchaininfo(self):
        return {'chain': self.chain, 'pruned': False, 'blocks': self.rpc_getblockcount()}

    def rpc_getblockcount(self):
        """The lowest tip of the sources, a block every source has, with its hash agreed by every source."""
        tip = min(int(x) for x in self._all('/blocks/tip/height'))
        hsh = self._agreed_hash(tip)
        if self.anchor != (tip, hsh):
            for h in [h for h in self.chain_hashes if h >= tip]: del self.chain_hashes[h]
            self.chain_hashes[tip] = hsh; self.anchor = (tip, hsh)
        return tip

    def _agreed_hash(self, height):
        h = self._agreed(f'/block-height/{height}', f'the hash of block {height:,}')
        if len(h) != 64: raise Mismatch(f'not a block hash at {height:,}: {h[:80]}')
        return h

    def header(self, hsh):
        """The previous hash of a checked header, from the first source (the others if it fails)."""
        if hsh in self.blocks: return self.blocks[hsh]['prev']
        last = None
        for k in range(len(self.urls)):
            try: return check_header(bytes.fromhex(self.fetch(k, f'/block/{hsh}/header', False)), hsh, self.min_work)[0]
            except (Mismatch, ConnectionError, LookupError, ValueError) as e: last = e
        raise Mismatch(f'no source served a header of {hsh} that passes its checks: {last}')

    def rpc_getbestblockhash(self):
        """Changes when any source's tip does (the scanner only compares it with the last one)."""
        return '-'.join(self._all('/blocks/tip/hash'))

    def rpc_getblockhash(self, height):
        if self.anchor is None or height > self.anchor[0]: self.rpc_getblockcount()
        if height > self.anchor[0]: raise RPCError('getblockhash', -8, 'block height out of range')
        if height in self.chain_hashes: return self.chain_hashes[height]
        low = min(h for h in self.chain_hashes if h > height)
        if low - height > WALK: return self._agreed_hash(height)
        for h in range(low, height, -1):                     # down the previous hashes, each header checked
            self.chain_hashes[h - 1] = self.header(self.chain_hashes[h])
        return self.chain_hashes[height]

    def rpc_getblockheader(self, hsh, verbose=True):
        b = self.block(hsh)                                  # the scanner reads the block next: one request for both
        return {'hash': hsh, 'height': b['height'], 'previousblockhash': b['prev'], 'time': b['time']}

    def rpc_getblock(self, hsh, verbosity=1):
        b = self.block(hsh)
        if verbosity == 1:
            return {'hash': hsh, 'height': b['height'], 'time': b['time'], 'previousblockhash': b['prev'],
                    'tx': [t.txid() for t in b['txs']]}
        if verbosity != 3: raise RPCError('getblock', -8, 'only verbosity 1 and 3 from Esplora sources')
        out = []
        for pos, t in enumerate(b['txs']):
            if pos == 0:
                out.append({'vin': [{'coinbase': t.ins[0][2].hex()}], 'vout': []}); continue
            j = self.tx_json(t)
            out.append(j if j else {'vin': [], 'vout': []})   # a stand-in keeps the positions
        return {'hash': hsh, 'height': b['height'], 'time': b['time'], 'previousblockhash': b['prev'], 'tx': out}

    def tx_json(self, t):
        """A transaction as getblock with verbosity 3 gives it, for one the scanner's pre-filter would pick, else None.
        Spent outputs are read only where the pre-filter needs them."""
        seg = [i for i, (k, last) in enumerate(t.wits) if k >= 40 and 1500 <= last <= 3600]
        leg = [i for i, (txid, vout, ss) in enumerate(t.ins)
               if i not in seg and (len(ss) >= LEGACY_SCRIPTSIG or self.known_funding(txid, vout))]
        outs = [n for n, (_, spk) in enumerate(t.outs) if len(spk) >= 4000]
        prev = {}
        for i in leg:
            txid, vout, _ = t.ins[i]
            pv = self.prevout(txid, vout, with_height=False)
            if len(pv['scriptPubKey']['hex']) >= 8000:
                pv['height'] = self.prevout(txid, vout)['height']; prev[i] = pv
        if not (seg or prev or outs): return None
        for i in seg: prev[i] = self.prevout(*t.ins[i][:2])
        tx = parse_tx(t.raw)
        fee = self.fee(t)
        vin = []
        for i, inp in enumerate(tx.inputs):
            v = {'txid': inp.txid, 'vout': inp.vout, 'scriptSig': {'hex': inp.script_sig.hex()}}
            if inp.witness: v['txinwitness'] = [x.hex() for x in inp.witness]
            if i in prev: v['prevout'] = prev[i]
            vin.append(v)
        return {'txid': t.txid(), 'hex': t.raw.hex(), 'vsize': tx.vsize(), 'fee': fee, 'vin': vin,
                'vout': [{'n': n, 'value': btc(v), 'scriptPubKey': {'hex': spk.hex()}} for n, (v, spk) in enumerate(t.outs)]}

    def rpc_getrawtransaction(self, txid, verbosity=0, blockhash=None):
        if blockhash is None: raise RPCError('getrawtransaction', -8, 'a block hash is needed with Esplora sources')
        b = self.block(blockhash)
        if txid not in b['by_txid']: raise RPCError('getrawtransaction', -5, f'{txid} is not in block {blockhash}')
        t = b['txs'][b['by_txid'][txid]]
        if not verbosity: return t.raw.hex()
        if b['by_txid'][txid] == 0: vin = [{'coinbase': t.ins[0][2].hex()}]
        else: vin = [{'txid': x[0], 'vout': x[1]} for x in t.ins]
        j = {'txid': txid, 'hex': t.raw.hex(), 'vsize': parse_tx(t.raw).vsize(), 'vin': vin,
             'vout': [{'n': n, 'value': btc(v), 'scriptPubKey': {'hex': spk.hex()}} for n, (v, spk) in enumerate(t.outs)]}
        if verbosity >= 2 and b['by_txid'][txid] != 0: j['fee'] = self.fee(t)
        return j

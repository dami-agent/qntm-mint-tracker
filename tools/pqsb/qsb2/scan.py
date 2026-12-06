"""The explorer's scanner: finds every PQSB transaction in the blocks of one's own Bitcoin Core node, checks it, and
writes a JSON index for the static page in explorer/. docs/explorer.md has the setup.

    python3 -m qsb2 scan [--from HEIGHT] [--index explorer/index.json] [--follow] [--mempool]
                         [--datadir DIR | --cookie FILE] [--rpc-url URL] [--chain main]
                         [--interval SECONDS] [--source node | esplora] [--esplora-url URL ...]

By default one's own node is the only source of chain data, its RPC stays on localhost, and nothing here calls another
service. With `--source esplora` the blocks come instead from public Esplora APIs (mempool.space and blockstream.info),
checked here against their proof of work, merkle root and witness commitment, with each block's hash agreed by every
source (qsb2/esplora.py has what is checked and what is left to trust); no node is needed, and no mempool is read.

How a transaction is found. Each block comes from `getblock HASH 3`, which gives every transaction's hex and, from the
node's undo data, the output each input spends (no txindex). A pre-filter on that JSON picks the candidates:
  a SegWit spend   an input whose witness has 40 or more items and a last item, the witness script, of 1,500 to 3,600 bytes
  a Legacy funding an output whose scriptPubKey is 4,000 bytes or more
  a Legacy spend   an input whose prevout's scriptPubKey is 4,000 bytes or more
and only those are parsed (tx.parse_tx) and classified.

How a script is classified. A script's shape is its opcodes, its small pushes, and the lengths of its pushes of 20
bytes or more (as tests/run.py compares a Legacy script with a fresh lock). It identifies a layout without a secret.
The one thing a level changes in a layout is the constant of each `OP_SIZE <D> OP_EQUALVERIFY`, T's exact length at
a position; so the shape is taken with those constants masked, matched against the masked shape of every known
layout, and the constants read out give D, and D the level. Known layouts: SegWit PQSB with pins
(p2wsh_pins.LEVELS, and level 96 of earlier releases), the earlier P2WSH lock without pins (its levels in implementation-main/qsb2/p2wsh.py), the first
version with 88 commitments and the clamp, Legacy PQSB (legacy_four.LEVELS) and three settings of the paper. A script
with 20 or more pushes of 20 bytes and OP_CODESEPARATOR and signature-check blocks that matches none is recorded as
layout "unknown", so that other people's variants show up.

What is checked on a spend: the model of the script (model.run), Bitcoin Core's consensus library (check.py, null where
verifier/ is not built), for SegWit the witness script against the spent output's program, the script rebuilt from its
commitments and key, and the relay limits for P2WSH; for the lock with pins, the arrangements a spend leaves a forger;
and T's length at each position against D.
"""
import argparse
import hashlib
import json
import math
import os
import sys
import tempfile
import time
from types import SimpleNamespace

from . import check, legacy_four, model, p2wsh, p2wsh_pins, predicate as pr
from .esplora import Esplora, DEFAULT_URLS
from .rpc import RPC, RPCError, CHAINS, sats
from .script import (OP_SIZE, OP_EQUALVERIFY, OP_CODESEPARATOR, OP_CHECKSIGVERIFY, OP_CHECKMULTISIGVERIFY, parse,
                     push_value, decode_num, count_ops)
from .tx import parse_tx

FIRST_HEIGHT = 978_243          # the funding of the first SegWit PQSB spend on mainnet
RECENT = 12                     # block hashes kept for finding a reorg
INDEX_VERSION = 1

# The P2WSH lock without pins (the first SegWit PQSB after the clamp was dropped): level: (lengths of T, commitments).
# A copy of LEVELS in ../implementation-main/qsb2/p2wsh.py, which this package does not import (it is another qsb2);
# tests/scan.py checks the copy against that file.
P2WSH_NOPIN_LEVELS = {
    64: ((58,) * 2 + (59,) * 8, 90),
    68: ((58,) * 3 + (59,) * 6, 121),
    72: ((58,) * 3 + (59,) * 7, 90),
    76: ((58,) * 4 + (59,) * 5, 121),
    80: ((58,) * 4 + (59,) * 6, 90),
    84: ((57,) + (58,) * 3 + (59,) * 5, 121),
    88: ((57,) + (58,) * 3 + (59,) * 6, 90),
    92: ((56,) + (58,) * 3 + (59,) * 5, 121),
}
FIRST_VERSION = (p2wsh.LIMITS, 88)              # 4 x 58 then 6 x 59, 88 commitments, the clamp: level 80

# Levels of the lock with pins that earlier releases offered, beside p2wsh_pins.LEVELS: {(n, h, k): {D: level}}.
P2WSH_PINS_EARLIER = {(79, 9, 4): {(55, 58) + (59,) * 7: 96}}

# Legacy PQSB settings of the paper beside legacy_four.LEVELS: (D, t, K, Ns).
LEGACY_PAPER = (((56, 56, 56, 56), (4, 4, 4), 157, (18, 20, 21, 21)),
                ((56, 56, 56, 56), (4, 4, 4), 110, (13, 13, 14, 14)),
                ((56, 56, 56, 55), (3, 4, 5), 220, (30, 30, 20, 50)))

# Pools by a tag in their coinbase scriptSig, compared without case. Only a label for the page, read from the block.
POOLS = (('MARA Pool', ('mara pool', 'mara made in usa', 'marathon')), ('Foundry USA', ('foundry usa',)),
         ('AntPool', ('antpool', 'mined by antpool')), ('F2Pool', ('f2pool', '七彩神仙鱼')),
         ('ViaBTC', ('viabtc',)), ('SpiderPool', ('spiderpool',)), ('Binance Pool', ('/binance/',)),
         ('Braiins Pool', ('/slush/', 'braiins')), ('Luxor', ('luxor',)), ('SECPOOL', ('secpool',)),
         ('Poolin', ('poolin',)), ('BTC.com', ('btc.com',)), ('OCEAN', ('ocean.xyz',)), ('SBI Crypto', ('sbicrypto',)),
         ('Ultimus Pool', ('ultimus',)), ('WhitePool', ('whitepool',)), ('Titan', ('titan.io',)), ('EMCD', ('emcd',)),
         ('Carbon Negative', ('carbon negative',)), ('Mining Squared', ('mining squared', 'bsquared')),
         ('BitFuFu', ('bitfufu',)), ('Innopolis Tech', ('innopolis',)), ('KuCoin Pool', ('kucoin',)),
         ('Bitdeer', ('bitdeer',)), ('NiceHash', ('nicehash',)), ('Public Pool', ('public-pool',)),
         ('CKPool', ('ckpool',)), ('GDPool', ('gdpool',)), ('Lincoin', ('lincoin',)))


# ---------------------------------------------------------------- the layouts
def shape(script):
    """(the masked shape, D read from it, the parsed items), or None if the script does not parse. The masked shape
    is the shape with each `OP_SIZE <n> OP_EQUALVERIFY` constant replaced by 'D'."""
    try: items = list(parse(script))
    except (ValueError, IndexError): return None
    out, D = [], []
    for i, (o, it) in enumerate(items):
        if (0 < i < len(items) - 1 and items[i - 1][0] == OP_SIZE and items[i + 1][0] == OP_EQUALVERIFY
                and push_value(o, it) is not None and len(it) < 20):
            D.append(decode_num(push_value(o, it))); out.append('D')
        else:
            out.append((o, it if len(it) < 20 else len(it)))
    return tuple(out), tuple(D), items


class Family:
    """A layout: its masked shape and the levels by D."""

    def __init__(self, name, mode, title, detail, script, levels, **params):
        self.name, self.mode, self.title, self.detail = name, mode, title, detail
        self.key, _, _ = shape(script)
        self.levels = dict(levels)
        self.p = SimpleNamespace(**params)

    def describe(self):
        return dict(mode=self.mode, title=self.title, detail=self.detail)


def _coms(n):
    return [hashlib.sha1(b'shape %d' % j).digest() for j in range(n)]     # stand-ins: a shape has no secret


_PUB = b'\x02' + bytes(32)


def families():
    """Every known layout, built once: the scripts of SegWit PQSB are built from stand-in commitments and key, those of
    Legacy PQSB from a fresh lock of each setting (milliseconds)."""
    out = []
    pins = {}                                             # the layouts of the levels: (commitments, positions, pins)
    for b, (limits, n, k) in sorted(p2wsh_pins.LEVELS.items()):
        pins.setdefault((n, len(limits), k), {})[tuple(limits)] = b
    for (n, h, k), lv in P2WSH_PINS_EARLIER.items():      # levels of earlier releases, still found on the chain
        for limits, b in lv.items(): pins.setdefault((n, h, k), {}).setdefault(limits, b)
    for (n, h, k), lv in pins.items():                     # the first layout keeps its name, p2wsh-pins
        name = 'p2wsh-pins' if (n, h, k) == (79, 9, 4) else f'p2wsh-pins-{n}'
        out.append(Family(name, 'segwit', 'SegWit PQSB, P2WSH lock with pins', f'{h} positions, {n} commitments, {k} pins',
                          p2wsh_pins.script_of(_coms(n), _PUB, next(iter(lv)), k), lv, n=n, h=h, k=k, clamp=False))
    for n in sorted({n for _, n in P2WSH_NOPIN_LEVELS.values()}):
        lv = {tuple(L): b for b, (L, m) in P2WSH_NOPIN_LEVELS.items() if m == n}
        h = len(next(iter(lv)))
        out.append(Family(f'p2wsh-nopins-{n}', 'segwit', 'SegWit PQSB, P2WSH lock without pins',
                          f'{h} positions, {n} commitments, no clamp', p2wsh.script_of(_coms(n), _PUB, next(iter(lv))),
                          lv, n=n, h=h, k=0, clamp=False))
    L, n = FIRST_VERSION
    out.append(Family('p2wsh-first', 'segwit', 'SegWit PQSB, first version', f'{len(L)} positions, {n} commitments, clamp on the last index',
                      p2wsh.script_of(_coms(n), _PUB, L, clamp=True), {tuple(L): 80}, n=n, h=len(L), k=0, clamp=True))
    seen = {}
    for b, (D, t, K, Ns) in sorted(legacy_four.LEVELS.items()):
        seen.setdefault((tuple(t), K, tuple(Ns)), {})[tuple(D)] = b
    for D, t, K, Ns in LEGACY_PAPER:
        lv = seen.setdefault((tuple(t), K, tuple(Ns)), {})
        lv.setdefault(tuple(D), round(-math.log2(legacy_four.Lock.forgery_bound(SimpleNamespace(D=D)))))
    for (t, K, Ns), lv in seen.items():
        D = next(iter(lv))
        paper = not any((tuple(v[1]), v[2], tuple(v[3])) == (t, K, Ns) for v in legacy_four.LEVELS.values())
        name = f'legacy-four-{K}' + ('-paper' if paper else '')
        out.append(Family(name, 'legacy', 'Legacy PQSB, four components' + (' (a setting of the paper)' if paper else ''),
                          f'list of {K}, openings {", ".join(map(str, t))}, scalars {", ".join(map(str, Ns))}',
                          legacy_four.Lock.generate(D, t, K, Ns).script, lv, t=t, K=K, Ns=Ns))
    keys = [f.key for f in out]
    assert len(set(keys)) == len(keys), 'two layouts have the same masked shape'
    return out


class Catalogue:
    def __init__(self):
        self.families = families()
        self.by_key = {(f.mode, f.key): f for f in self.families}

    def classify(self, script, mode):
        """dict(layout, family, D, level) for a script of `mode` ('segwit' or 'legacy'), or None if it is not PQSB-like."""
        got = shape(script)
        if got is None: return None
        key, D, items = got
        f = self.by_key.get((mode, key))
        if f: return dict(layout=f.name, family=f, D=list(D), level=f.levels.get(D), items=items)
        if pqsb_like(items): return dict(layout='unknown', family=None, D=list(D) or None, level=None, items=items)
        return None

    def describe(self):
        d = {f.name: f.describe() for f in self.families}
        d['unknown'] = dict(mode=None, title='PQSB-like, unknown layout',
                            detail='20 or more 20-byte commitments and OP_CODESEPARATOR / signature-check blocks, matching no known layout')
        return d


def pqsb_like(items):
    """20 or more pushes of 20 bytes, followed by OP_CODESEPARATOR and signature-check blocks."""
    n20, first = 0, None
    for i, (o, it) in enumerate(items):
        if o == 0x14:
            n20 += 1
            if first is None: first = i
    if n20 < 20: return False
    rest = [o for o, _ in items[first:]]
    return OP_CODESEPARATOR in rest and (OP_CHECKSIGVERIFY in rest or OP_CHECKMULTISIGVERIFY in rest)


# ---------------------------------------------------------------- the checks of a spend
def p2wsh_spk(script):
    return b'\x00\x20' + hashlib.sha256(script).digest()


def forgery_bits(cls, arrangements=None):
    f = cls['family']
    if f is None or not cls['D']: return None
    D = tuple(cls['D'])
    try:
        if f.mode == 'legacy': b = legacy_four.Lock.forgery_bound(SimpleNamespace(D=D))
        elif f.p.k: b = p2wsh_pins.PinLock.forgery_bound(SimpleNamespace(D=D, h=f.p.h, cutoff=math.factorial(f.p.h - f.p.k)), arrangements)
        else: b = p2wsh.Lock.forgery_bound(SimpleNamespace(D=D, h=f.p.h))
        return round(-math.log2(b), 2)
    except (ValueError, KeyError, TypeError):
        return None


def verify_spend(tx, raw_hex, index, spk, value, cls, mode):
    """(checks, details) for input `index` of tx, which spends an output (spk, value) whose script, of `mode`
    ('segwit': the witness script; 'legacy': spk itself), classified as cls. Each check is True, False, or None where
    it could not run."""
    f, inp = cls['family'], tx.inputs[index]
    checks, det = {}, {}
    segwit = mode == 'segwit'
    if segwit:
        wit = inp.witness; script = wit[-1]
        checks['script_hash'] = spk == p2wsh_spk(script)
        ok, why, _ = model.run(script, wit[:-1], tx, index, value, legacy=False)
        checks['relay'] = not model.p2wsh_relay_rules(wit)
        if not checks['relay']: det['relay'] = model.p2wsh_relay_rules(wit)
        det['witness_items'] = len(wit); det['witness_bytes'] = sum(len(x) for x in wit)
    else:
        script = spk
        try: stack = [push_value(o, it) for o, it in parse(inp.script_sig)]
        except ValueError: stack = [None]
        if any(x is None for x in stack): ok, why = False, 'the scriptSig is not push-only'
        else: ok, why, _ = model.run(script, stack, tx, index)
        det['scriptsig_items'] = len(stack); det['scriptsig_bytes'] = len(inp.script_sig)
    checks['model'] = ok; det['model'] = why
    try: checks['consensus'] = check.consensus_output(raw_hex, spk, value, index)
    except RuntimeError as e: checks['consensus'] = None; det['consensus'] = str(e)
    if f is None:
        return checks, det
    D = cls['D']
    try:
        if segwit:
            items = cls['items']; p = f.p
            coms = [push_value(o, it) for o, it in items[:p.n]][::-1]
            pub = push_value(*items[-2])
            rebuilt = (p2wsh_pins.script_of(coms, pub, D, p.k) if p.k else p2wsh.script_of(coms, pub, D, clamp=p.clamp))
            checks['rebuilt'] = rebuilt == script
            Ts, idx, at = [None] * p.h, [None] * p.h, 1
            for i in reversed(range(p.h)):                    # [tag] T A opening B index, the last position first
                g = wit[at:at + (6 if i < p.k else 5)]; at += len(g)
                Ts[i], idx[i] = g[-5], decode_num(g[-1])
            if p.k:
                pool, entries, tags = list(range(p.n)), [], []
                for i, d in enumerate(idx):
                    entries.append(pool.pop(d))
                    if i < p.k: tags.append(pool.pop(d + i))
                left = p2wsh_pins.arrangements(p.n, p.h, p.k, entries, tags)
                cutoff = math.factorial(p.h - p.k)
                checks['arrangements'] = left <= cutoff
                det['arrangements'] = left; det['cutoff'] = cutoff
                det['forgery_bits_spend'] = forgery_bits(cls, left)
        else:
            labels = legacy_four.Lock.witness_labels(SimpleNamespace(t=f.p.t))
            stack = [push_value(o, it) for o, it in parse(inp.script_sig)]
            if len(stack) != len(labels): raise ValueError('the scriptSig has another number of items than the layout')
            got = dict(zip(labels, stack))
            Ts = [got[('T', i)] for i in range(4)]
        det['t_lengths'] = [len(x) for x in Ts]
        checks['t_lengths'] = det['t_lengths'] == list(D)
    except (ValueError, IndexError, TypeError, KeyError) as e:
        checks['t_lengths'] = False; det['t_lengths_error'] = f'the items do not fit the layout: {e}'
    return checks, det


def all_ok(checks):
    """No check false, and the model run where it applies (a spend; a funding has no witness to run)."""
    return all(v is not False for v in checks.values()) and checks.get('model', True) is True


# ---------------------------------------------------------------- the miner
def miner_of(coinbase_hex):
    """{tag: the printable ASCII runs of 4 or more characters, pool: a name from POOLS or None}."""
    raw = bytes.fromhex(coinbase_hex or '')
    runs, cur = [], bytearray()
    for b in raw + b'\x00':
        if 0x20 <= b < 0x7f: cur.append(b)
        else:
            if len(cur) >= 4: runs.append(cur.decode().strip())
            cur = bytearray()
    tag = ' '.join(r for r in runs if r)
    low = raw.decode('utf-8', 'replace').lower()
    pool = next((name for name, keys in POOLS if any(k in low for k in keys)), None)
    return dict(tag=tag[:120], pool=pool)


# ---------------------------------------------------------------- the index
def empty_index(chain):
    return dict(version=INDEX_VERSION, chain=chain, updated=None, start_height=None, tip=None, recent_blocks=[],
                entries=[], mempool=[], layouts={})


def load_index(path):
    try:
        with open(path) as f: d = json.load(f)
    except FileNotFoundError:
        return None
    if d.get('version') != INDEX_VERSION: raise SystemExit(f'{path}: an index of another version; move it away to start afresh')
    return d


def write_index(path, d):
    """Atomically: a temporary file in the same folder, then a rename."""
    d['entries'].sort(key=sort_key)
    folder = os.path.dirname(os.path.abspath(path))
    os.makedirs(folder, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix='.index-', suffix='.json', dir=folder)
    try:
        with os.fdopen(fd, 'w') as f:
            json.dump(d, f, indent=1, sort_keys=False)
            f.write('\n'); f.flush(); os.fsync(f.fileno())
        os.chmod(tmp, 0o644)
        os.replace(tmp, path)
    except BaseException:
        try: os.unlink(tmp)
        except OSError: pass
        raise


def sort_key(e):
    pos = e.get('position')
    return (e['height'], -1 if pos is None else pos, 0 if e['kind'] == 'funding' else 1, e['n'])


def entry_id(txid, kind, n):
    return f'{txid}:{kind}:{n}'


# ---------------------------------------------------------------- the scanner
class Scanner:
    def __init__(self, rpc, path, log=print, catalogue=None):
        self.rpc, self.path, self.log = rpc, path, log
        self.cat = catalogue or Catalogue()
        info = rpc.call('getblockchaininfo')
        self.chain = info['chain']
        if info.get('pruned'):
            self.prune_height = info.get('pruneheight')
        else:
            self.prune_height = None
        d = load_index(path)
        if d and d.get('chain') != self.chain:
            raise SystemExit(f'{path} is an index of {d.get("chain")}, and the node is on {self.chain}')
        self.d = d or empty_index(self.chain)
        self.d['layouts'] = self.cat.describe()
        self.by_id = {e['id']: e for e in self.d['entries']}
        self.miners = {}
        self.mempool_seen = {}                               # txid: an entry or None, for the mempool pass

    # ---- the stored chain
    def tip_height(self):
        return self.d['tip']['height'] if self.d['tip'] else None

    def remember(self, height, hsh):
        r = [x for x in self.d['recent_blocks'] if x[0] < height] + [[height, hsh]]
        self.d['recent_blocks'] = r[-RECENT:]
        self.d['tip'] = dict(height=height, hash=hsh)

    def find_fork(self):
        """The height of the last stored block still on the node's chain, or None if all stored blocks agree."""
        recent = self.d['recent_blocks']
        if not recent: return None
        best = self.rpc.call('getblockcount')
        for h, hsh in reversed(recent):
            if h <= best and self.rpc.call('getblockhash', h) == hsh:
                return None if h == recent[-1][0] else h
        low = recent[0][0] - 1
        self.log(f'reorg deeper than the {len(recent)} stored blocks: rescanning from {low + 1:,}')
        return low

    def rollback(self, height):
        """Drops every entry above `height`, unlinks what they spent, and drops fundings that only a dropped spend
        had shown (a SegWit lock is known by its spend alone)."""
        gone = {e['id'] for e in self.d['entries'] if e['height'] > height}
        keep = []
        for e in self.d['entries']:
            if e['id'] in gone: continue
            sb = e.get('spent_by')
            if sb and entry_id(sb['txid'], 'spend', sb['input']) in gone:
                if e.get('derived'): continue
                e['spent_by'] = None
            keep.append(e)
        self.d['entries'] = keep
        self.by_id = {e['id']: e for e in keep}
        self.d['recent_blocks'] = [x for x in self.d['recent_blocks'] if x[0] <= height]
        if height < 0: self.d['tip'] = None
        else: self.d['tip'] = dict(height=height, hash=self.rpc.call('getblockhash', height))
        if self.d['recent_blocks'] and self.d['recent_blocks'][-1][0] != height: self.d['recent_blocks'] = []
        if not self.d['recent_blocks'] and height >= 0: self.d['recent_blocks'] = [[height, self.d['tip']['hash']]]
        self.log(f'rolled back to {height:,}: {len(gone)} entries dropped')

    # ---- one block
    def miner(self, block_hash, coinbase_hex=None):
        if block_hash not in self.miners:
            if coinbase_hex is None:
                blk = self.rpc.call('getblock', block_hash, 1)
                coinbase_hex = self.rpc.call('getrawtransaction', blk['tx'][0], 1, block_hash)['vin'][0].get('coinbase', '')
            self.miners[block_hash] = miner_of(coinbase_hex)
        return self.miners[block_hash]

    def block(self, height, hsh=None):
        hsh = hsh or self.rpc.call('getblockhash', height)
        try:
            blk = self.rpc.call('getblock', hsh, 3)
        except RPCError as e:
            if 'prun' in e.message.lower():
                raise SystemExit(f'block {height:,} is pruned on this node: the scan needs every block from its start '
                                 '(docs/explorer.md, "Pruning")')
            raise
        return self.process(blk)

    def process(self, blk):
        height, bh = blk['height'], blk['hash']
        cb = blk['tx'][0]['vin'][0].get('coinbase', '') if blk['tx'] else ''
        miner = self.miner(bh, cb)
        found = 0
        for pos, txj in enumerate(blk['tx']):
            if pos == 0: continue
            seg = [i for i, v in enumerate(txj['vin'])
                   if len(v.get('txinwitness') or ()) >= 40 and 3000 <= len(v['txinwitness'][-1]) <= 7200]
            leg = [i for i, v in enumerate(txj['vin'])
                   if len(((v.get('prevout') or {}).get('scriptPubKey') or {}).get('hex', '')) >= 8000]
            outs = [o['n'] for o in txj['vout'] if len(o['scriptPubKey']['hex']) >= 8000]
            if not (seg or leg or outs): continue
            tx = parse_tx(bytes.fromhex(txj['hex']))
            ctx = dict(height=height, block_hash=bh, position=pos, time=blk['time'], miner=miner,
                       fee=sats(txj['fee']) if txj.get('fee') is not None else None, vsize=txj.get('vsize'),
                       out_value=sum(v for v, _ in tx.outputs))
            for i in sorted(set(seg) | set(leg)):
                pv = txj['vin'][i]['prevout']
                found += self.spend(tx, txj['hex'], i, bytes.fromhex(pv['scriptPubKey']['hex']), sats(pv['value']),
                                    pv.get('height'), 'segwit' if i in seg else 'legacy', ctx)
            for n in outs:
                found += self.funding(tx, n, ctx)
        return found

    def spend(self, tx, raw_hex, i, spk, value, prev_height, mode, ctx, mempool=False):
        if mode == 'segwit':
            script = tx.inputs[i].witness[-1]
            if len(tx.inputs[i].witness) < 40: return 0
        else:
            script = spk
        cls = self.cat.classify(script, mode)
        if not cls: return 0
        checks, det = verify_spend(tx, raw_hex, i, spk, value, cls, mode)
        txid, inp = tx.txid(), tx.inputs[i]
        e = dict(id=entry_id(txid, 'spend', i), txid=txid, kind='spend', n=i, **self._lock_fields(cls, script, mode))
        e.update(ctx)
        e.update(value=value, fee_rate=round(ctx['fee'] / ctx['vsize'], 2) if ctx.get('fee') is not None and ctx.get('vsize') else None,
                 funding=dict(txid=inp.txid, vout=inp.vout, height=prev_height), checks=checks, ok=all_ok(checks), details=det)
        if mempool: return e
        self.put(e)
        fid = entry_id(inp.txid, 'funding', inp.vout)
        link = dict(txid=txid, input=i, height=ctx['height'])
        if fid in self.by_id:
            self.by_id[fid]['spent_by'] = link
        elif prev_height is not None:
            self.put(self.derived_funding(inp.txid, inp.vout, prev_height, value, spk, cls, script, mode, link))
        self.log(f'  {ctx["height"]:,}  spend    {txid}  {e["layout"]}, level {e["level"]}, ' +
                 ('all checks pass' if e['ok'] else f'CHECKS {checks}'))
        return 1

    def funding(self, tx, n, ctx):
        value, spk = tx.outputs[n]
        cls = self.cat.classify(spk, 'legacy')
        if not cls: return 0
        txid = tx.txid()
        e = dict(id=entry_id(txid, 'funding', n), txid=txid, kind='funding', n=n, **self._lock_fields(cls, spk, 'legacy'))
        e.update(ctx)
        old = self.by_id.get(e['id'])
        e.update(value=value, fee_rate=round(ctx['fee'] / ctx['vsize'], 2) if ctx.get('fee') is not None and ctx.get('vsize') else None,
                 spent_by=old.get('spent_by') if old else None, checks=self._funding_checks(spk), details={}, derived=False)
        e['ok'] = all_ok(e['checks'])
        self.put(e)
        self.log(f'  {ctx["height"]:,}  funding  {txid}:{n}  {e["layout"]}, level {e["level"]}, {value:,} sats')
        return 1

    def _funding_checks(self, script):
        return dict(limits=len(script) <= 10_000 and count_ops(script) <= 201)

    def _lock_fields(self, cls, script, mode):
        f = cls['family']
        return dict(mode=f.mode if f else mode, layout=cls['layout'], level=cls['level'], D=cls['D'],
                    forgery_bits=forgery_bits(cls), script_bytes=len(script), script_ops=count_ops(script),
                    script_sha256=hashlib.sha256(script).hexdigest())

    def derived_funding(self, txid, vout, height, value, spk, cls, script, mode, link):
        """The funding of a spend whose funding was not seen (a SegWit lock, known by its spend alone, or a funding
        below the scanned range): read from the node by height, without a txindex."""
        e = dict(id=entry_id(txid, 'funding', vout), txid=txid, kind='funding', n=vout, **self._lock_fields(cls, script, mode))
        e.update(height=height, block_hash=None, position=None, time=None, miner=None, fee=None, vsize=None, fee_rate=None,
                 value=value, out_value=None, spent_by=link, derived=True, details={})
        e['checks'] = dict(script_hash=spk == p2wsh_spk(script)) if mode == 'segwit' else self._funding_checks(spk)
        e['ok'] = all_ok(e['checks'])
        try:
            bh = self.rpc.call('getblockhash', height)
            e['block_hash'] = bh
            blk = self.rpc.call('getblock', bh, 1)
            e['time'] = blk['time']
            e['position'] = blk['tx'].index(txid) if txid in blk['tx'] else None
            e['miner'] = self.miner(bh)
            rt = self.rpc.call('getrawtransaction', txid, 2, bh)
            e['vsize'] = rt.get('vsize')
            if rt.get('fee') is not None: e['fee'] = sats(rt['fee'])
            e['out_value'] = sum(sats(o['value']) for o in rt['vout'])
            if e['fee'] is not None and e['vsize']: e['fee_rate'] = round(e['fee'] / e['vsize'], 2)
        except (RPCError, ValueError) as x:
            e['details']['note'] = f'the funding block could not be read in full: {x}'
        return e

    def put(self, e):
        self.by_id[e['id']] = e
        self.d['entries'] = [x for x in self.d['entries'] if x['id'] != e['id']] + [e]

    # ---- the mempool
    def mempool(self):
        """Unconfirmed SegWit spends: the mempool's new transactions, fetched in batches as hex, pre-filtered by size,
        and their candidate inputs' outputs read with gettxout."""
        txids = self.rpc.call('getrawmempool')
        live = set(txids)
        self.mempool_seen = {t: v for t, v in self.mempool_seen.items() if t in live}
        new = [t for t in txids if t not in self.mempool_seen]
        for at in range(0, len(new), 500):
            part = new[at:at + 500]
            for t, raw in zip(part, self.rpc.batch([('getrawtransaction', t) for t in part])):
                self.mempool_seen[t] = self.mempool_tx(raw) if raw and len(raw) >= 3000 else None
        self.d['mempool'] = sorted((e for e in self.mempool_seen.values() if e), key=lambda e: (e['txid'], e['n']))

    def mempool_tx(self, raw_hex):
        try: tx = parse_tx(bytes.fromhex(raw_hex))
        except (ValueError, IndexError): return None
        for i, inp in enumerate(tx.inputs):
            w = inp.witness
            if len(w) >= 40 and 1500 <= len(w[-1]) <= 3600:
                # The output it spends: from the UTXO set without the mempool (with it, an output a mempool
                # transaction spends reads as spent), or, for an unconfirmed parent, from the parent in the mempool.
                out = self.rpc.call('gettxout', inp.txid, inp.vout, False)
                if out:
                    value, spk = sats(out['value']), bytes.fromhex(out['scriptPubKey']['hex'])
                    ph = self.rpc.call('getblockcount') - out['confirmations'] + 1
                else:
                    try: parent = parse_tx(bytes.fromhex(self.rpc.call('getrawtransaction', inp.txid)))
                    except (RPCError, ValueError, IndexError): continue
                    if inp.vout >= len(parent.outputs): continue
                    (value, spk), ph = parent.outputs[inp.vout], None
                ctx = dict(height=None, block_hash=None, position=None, time=int(time.time()), miner=None,
                           fee=None, vsize=tx.vsize(), out_value=sum(v for v, _ in tx.outputs))
                ctx['fee'] = value - ctx['out_value'] if len(tx.inputs) == 1 else None
                e = self.spend(tx, raw_hex, i, spk, value, ph, 'segwit', ctx, mempool=True)
                if e: return e
        return None

    # ---- the scan
    def write(self):
        self.d['updated'] = int(time.time())
        write_index(self.path, self.d)

    def sync(self, start=None):
        """Scans from the stored tip, or from `start` when it is lower (an idempotent rescan), to the node's tip."""
        tip = self.tip_height()
        if tip is not None:
            fork = self.find_fork()
            if fork is not None: self.rollback(fork); tip = fork
        if start is not None and (tip is None or start <= tip):
            if tip is not None: self.rollback(start - 1)
            first = start
        else:
            first = tip + 1 if tip is not None else (FIRST_HEIGHT if self.chain == 'main' else 0)
        if self.d['start_height'] is None or first < self.d['start_height']: self.d['start_height'] = first
        if self.prune_height and first < self.prune_height:
            raise SystemExit(f'the node is pruned below {self.prune_height:,}; the scan starts at {first:,} (docs/explorer.md, "Pruning")')
        best = self.rpc.call('getblockcount')
        h, last_write, changed = first, time.time(), False
        while h <= best:
            hsh = self.rpc.call('getblockhash', h)
            hdr = self.rpc.call('getblockheader', hsh)
            prev = self.d['tip']
            if prev and h == prev['height'] + 1 and hdr.get('previousblockhash') != prev['hash']:
                fork = self.find_fork()                      # the chain moved under the scan
                self.rollback(fork if fork is not None else prev['height'] - 1)
                h = self.tip_height() + 1; best = self.rpc.call('getblockcount'); continue
            changed |= bool(self.block(h, hsh))
            self.remember(h, hsh)
            if h % 500 == 0: self.log(f'block {h:,} of {best:,}')
            if changed and time.time() - last_write > 5 or time.time() - last_write > 60:
                self.write(); last_write = time.time(); changed = False
            h += 1
            if h > best: best = self.rpc.call('getblockcount')
        return self.tip_height()


def summary(d):
    sp = [e for e in d['entries'] if e['kind'] == 'spend']
    fu = [e for e in d['entries'] if e['kind'] == 'funding']
    bad = [e for e in d['entries'] if not e['ok']]
    return (f"{len(fu)} fundings ({sum(1 for e in fu if not e.get('spent_by'))} unspent), {len(sp)} spends, "
            f"{len(d.get('mempool') or [])} in the mempool; {len(bad)} with a failed check; tip "
            f"{d['tip']['height']:,}" if d['tip'] else 'no block scanned')


# ---------------------------------------------------------------- the command
def add_arguments(s):
    s.add_argument('--from', dest='start', type=int, help=f'the first block to scan: by default the stored tip + 1, or '
                   f'{FIRST_HEIGHT:,} on mainnet (0 elsewhere) for a new index; lower than the stored tip rescans from there')
    s.add_argument('--index', default=os.path.join('explorer', 'index.json'), help='the JSON index to write (default explorer/index.json)')
    s.add_argument('--follow', action='store_true', help='keep running, and process new blocks as they come')
    s.add_argument('--mempool', action='store_true', help='also list unconfirmed SegWit PQSB spends')
    s.add_argument('--interval', type=float, default=10, help='seconds between polls of the node with --follow (default 10)')
    s.add_argument('--chain', default='main', choices=sorted(CHAINS), help='the chain of the node, for the cookie path and port')
    s.add_argument('--datadir', help='the node\'s data directory, for its cookie file')
    s.add_argument('--cookie', help='the node\'s cookie file, in place of --datadir')
    s.add_argument('--rpc-url', help='the node\'s RPC address (default http://127.0.0.1:8332 on mainnet)')
    s.add_argument('--source', choices=('node', 'esplora'), default='node',
                   help='where blocks come from: one\'s own node over RPC (default), or public Esplora APIs, checked here')
    s.add_argument('--esplora-url', action='append', metavar='URL',
                   help='an Esplora API, repeated for each source; every source must agree on each block hash '
                        f'(default: {" and ".join(DEFAULT_URLS)})')


def cmd_scan(a, log=print):
    if a.source == 'esplora':
        if a.mempool: raise SystemExit('--mempool needs a node: Esplora sources are read for blocks only')
        rpc = Esplora(a.esplora_url or DEFAULT_URLS, a.chain, log=log)
        if len(rpc.urls) < 2: log('one Esplora source only: its blocks are checked, but no other source confirms its chain')
        where = 'sources: ' + ', '.join(rpc.urls)
    else:
        rpc = RPC(a.rpc_url, a.cookie, a.datadir, a.chain)
        where = 'node'
    sc = Scanner(rpc, a.index, log)
    if a.source == 'esplora':                                # a Legacy spend of a lock the index lists is always read
        rpc.known_funding = lambda txid, vout: entry_id(txid, 'funding', vout) in sc.by_id
    if not os.path.exists(check.VERIFIER):
        log('verifier/ is not built: the consensus check is recorded as null (cd verifier && cargo build --release)')
    log(f'{where}: {sc.chain}, {rpc.call("getblockcount"):,} blocks; index {a.index}; {len(sc.cat.families)} known layouts')
    start = a.start
    try:
        while True:
            try:
                sc.sync(start); start = None
                if a.mempool: sc.mempool()
                sc.write()
                log(summary(sc.d))
                if not a.follow: return 0
                best, waited = rpc.call('getbestblockhash'), 0
                while rpc.call('getbestblockhash') == best:
                    time.sleep(a.interval); waited += a.interval
                    if a.mempool: sc.mempool(); sc.write()
                    elif waited >= 300: sc.write(); waited = 0    # keeps `updated` fresh, so the page is not marked stale
            except ConnectionError as e:                     # a source or the node did not answer, or sources differ
                if not a.follow: raise SystemExit(str(e))
                log(f'{e}; retrying in {max(a.interval, 30):.0f} s')
                time.sleep(max(a.interval, 30))
    except KeyboardInterrupt:
        sc.write(); log('stopped; ' + summary(sc.d))
        return 0

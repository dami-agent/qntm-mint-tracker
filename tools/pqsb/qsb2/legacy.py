"""What the legacy lock (legacy_four.py) and its solver jobs (legacy_four_solver.py) share with any legacy lock built
on subset-dependent digests: the dummy signatures and their keys, FindAndDelete, a model of the stack, the spend
transaction and its preimage, the Python search workers, and the cut digests the solver's jobs carry.
"""
import bisect
import hashlib
import struct

from . import ecc, predicate as pr
from .script import find_and_delete
from .solver import _compress, sha256_midstate
from .tx import Tx, Input, varint

N = ecc.N
PUSH = 10                                    # a dummy signature's push: 0x09 and its nine bytes
SEQ_END = 0xfffffff0                         # sequence numbers searched at one locktime


# The 58 numbers below 128 that are x-coordinates of curve points, the first numbers of the dummy signatures. A table,
# not 127 square roots each time a lock is loaded; tests/run.py computes it again.
DUMMY_X = (1, 2, 3, 4, 6, 8, 12, 13, 14, 16, 20, 22, 25, 27, 32, 33, 38, 39, 43, 44, 45, 47, 48, 52, 56, 57, 59, 61, 63,
           64, 66, 69, 73, 74, 76, 77, 81, 82, 83, 85, 88, 89, 90, 91, 95, 97, 102, 104, 106, 107, 110, 111, 112, 115, 118,
           119, 123, 126)


def dummy_signatures(count):
    """Distinct nine-byte signatures (x, y), x a curve x-coordinate below 128, type ALL. Public."""
    xs = DUMMY_X
    out = [bytes([0x30, 0x06, 0x02, 0x01, xs[i % len(xs)], 0x02, 0x01, i // len(xs) + 1, 1]) for i in range(count)]
    assert len(set(out)) == count and all(x[7] < 0x80 for x in out)
    return out


def _delete(code, sigs):
    for s in sigs: code = find_and_delete(code, s)
    return code


def _dummy_key(sig, z):
    """The key under which a nine-byte dummy signature verifies at digest z."""
    x, y = sig[4], sig[7]
    Q = ecc.mul(ecc.inv(x), ecc.add(ecc.mul(y, ecc.lift_x(x)), ecc.neg(ecc.mul(z))))
    assert ecc.verify(Q, z % N, x, y)
    return ecc.compress(Q)


class _Stack:
    """A model of the stack as labels, bottom first, from which every depth the script names is read."""

    def __init__(self, labels):
        self.s = list(labels)

    def depth(self, x):
        return len(self.s) - 1 - self.s.index(x)

    def push(self, x):
        self.s.append(x)

    def roll(self, x):
        d = self.depth(x); self.s.append(self.s.pop(len(self.s) - 1 - d)); return d

    def pick(self, x, copy):
        d = self.depth(x); self.s.append(copy); return d

    def pop(self, n):
        out = self.s[len(self.s) - n:]; del self.s[len(self.s) - n:]; return out


def spend_tx(outpoint, seq, locktime, outputs):
    """Version 1, one input: the lock. The nonce is the sequence number and the locktime, a time in the past."""
    tx = Tx(1, locktime)
    tx.inputs.append(Input(outpoint[0], outpoint[1], seq))
    tx.outputs = list(outputs)
    return tx


class _Pre:
    """A legacy preimage for the lock's only input, cut at the script: a head, the script, then a tail."""

    def __init__(self, outpoint, outputs):
        t = spend_tx(outpoint, 0, 0, outputs)
        self.head = struct.pack('<i', 1) + b'\x01' + t.inputs[0].outpoint()
        self.outs = varint(len(outputs)) + t.outputs_bytes()

    def state(self, code_len):
        return hashlib.sha256(self.head + varint(code_len))

    def tail(self, seq, locktime):
        return struct.pack('<I', seq) + self.outs + struct.pack('<II', locktime, 1)


def _zint(h):
    return int.from_bytes(hashlib.sha256(h.digest()).digest(), 'big')


def _lookup(keys, meta, d, a, L):
    """(j, e) of the scalar that gives d a short T of exactly the length between a and L, or None."""
    x = (-d) % N
    i = bisect.bisect_left(keys, x)
    for t in (i - 1, i if i < len(keys) else 0):
        u = (keys[t] - x) % N
        if a <= min(u, N - u) <= L: return meta[t]
    return None


_W = {}


class _Stop(Exception):
    pass


def _init(state):
    _W.update(state)


def _search_nonce(args):
    """The transaction-only component: sequence numbers seq0, seq0 + step, ... at one locktime."""
    seq0, step, count, locktime = args
    hX, hY, D, outs, keys, meta = _W['hX'], _W['hY'], _W['D0'], _W['outs'], _W['keys'], _W['meta']
    a, L = pr.bounds(D)
    near = _W.get('near0')
    if near is None or near[0] != (D, keys): near = _W['near0'] = ((D, keys), pr.near_keys(keys, L))
    n, prefixes = near[1]
    shift = 256 - 8 * n
    rest = outs + struct.pack('<II', locktime, 1)
    sha, pack, from_bytes = hashlib.sha256, struct.Struct('<I').pack, int.from_bytes
    for seq in range(seq0, seq0 + step * count, step):
        tl = pack(seq) + rest
        x = hX.copy(); x.update(tl); y = hY.copy(); y.update(tl)
        z1 = from_bytes(sha(x.digest()).digest(), 'big'); z0 = from_bytes(sha(y.digest()).digest(), 'big')
        if (z1 - z0) % N >> shift in prefixes:              # near a scalar: the exact test
            hit = _lookup(keys, meta, 2 * (z0 - z1) % N, a, L)
            if hit: return seq, hit, (seq - seq0) // step + 1
    return None, None, count


def _subset_tables(q):
    """What a worker makes once for a subset component at one nonce: for each free push, in script order, its offset
    and entry, the bytes from it to the next one, and the end of the preimage behind it; and the prefixes of the
    digests that can pass (_near_keys)."""
    base, pos, tl = q['base'], q['pos'], q['tail']
    at = [p for p, _ in pos]
    gap = [base[x:y] for x, y in zip(at, at[1:])] + [b'']
    end = [base[p + PUSH:] + tl for p in at]
    n, prefixes = pr.near_keys(q['keys'], pr.bounds(q['D'])[1], q['z0'])
    return at, [e for _, e in pos], gap, end, n, {v.to_bytes(n, 'big') for v in prefixes}


def _search_subset(args):
    """A subset component: all subsets whose first selected dummy signature, in script order, is at position c0, in
    lexicographic order of the positions. With a third argument, at most that many tries.

    The hash runs once over the script code up to each chosen push; the last push moves in the inner loop, which
    hashes the 31 bytes to the next push into a running state and the end of the preimage into a copy of it. A digest
    is turned into a number and looked up only if its first bytes are near a scalar."""
    comp, c0 = args[:2]
    limit = args[2] if len(args) > 2 else None
    q = _W['sub'][comp]
    if 'tables' not in q: q['tables'] = _subset_tables(q)
    at, entry, gap, end, nb, prefixes = q['tables']
    base, z0, keys, meta, picks = q['base'], q['z0'], q['keys'], q['meta'], q['picks']
    a, L = pr.bounds(q['D'])
    n = len(at); sha, from_bytes = hashlib.sha256, int.from_bytes; tries = 0; found = None

    def last(start, h, cursor, chosen):
        """The last push at start .. n - 1; h holds the preimage up to byte `cursor` of the script code."""
        nonlocal tries, found
        stop = n if limit is None else min(n, start + limit - tries)
        h.update(base[cursor:at[start]])
        for c in range(start, stop):
            x = h.copy(); x.update(end[c])
            dg = sha(x.digest()).digest()
            if dg[:nb] in prefixes:                         # near a scalar: the exact test
                hit = _lookup(keys, meta, 2 * (z0 - from_bytes(dg, 'big')) % N, a, L)
                if hit:
                    tries += c - start + 1; found = (chosen + [entry[c]], hit); return True
            h.update(gap[c])
        tries += stop - start
        if stop < n: raise _Stop
        return False

    def rec(depth, start, h, cursor, chosen):
        if depth == picks - 1: return last(start, h, cursor, chosen)
        run = h.copy(); run.update(base[cursor:at[start]])  # the preimage up to the push at c, as c moves on
        for c in range(start, n - (picks - 1 - depth)):
            if rec(depth + 1, c + 1, run.copy(), at[c] + PUSH, chosen + [entry[c]]): return True
            run.update(gap[c])
        return False

    h = q['h0'].copy(); h.update(base[:at[c0]])
    try: rec(1, c0 + 1, h, at[c0] + PUSH, [entry[c0]])
    except _Stop: pass
    return found, tries


# ---------------------------------------------------------------- the solver's jobs
def _digest_at(prefix, rest):
    """One digest whose four variable bytes (the sequence number, zero here) start right after `prefix`: the hash state
    before the block that holds them, the rounds of that block in front of them, and the end of the preimage."""
    full = prefix + rest
    cut = len(prefix) // 64 * 64
    at = len(prefix) - cut
    if len(full) - cut > 119:
        raise ValueError('the end of the preimage is too long for the solver: one output, its script at most 34 bytes')
    mid = sha256_midstate(full[:cut])
    return (struct.pack('<8I', *mid) + struct.pack('<QII', len(full), len(full) - cut, at)
            + struct.pack('<8I', *_compress(mid, full[cut:cut + 64], at // 4)) + full[cut:])


def _words(b):
    return b''.join(struct.pack('<I', w) for w in struct.unpack(f'>{len(b) // 4}I', b))


def _done(lines):
    for line in lines:
        if line and line[0] == 'DONE':
            d = dict(w.split('=') for w in line[1:]); return int(d['searched']), float(d['seconds'])
    return 0, 0.0


def _hits(lines, key):
    return [int(dict(w.split('=') for w in line[1:])[key]) for line in lines if line and line[0] == 'HIT']


def _sha(b):
    return hashlib.sha256(b)

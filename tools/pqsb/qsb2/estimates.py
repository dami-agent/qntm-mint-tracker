"""Expected time to sign, from the expected tries of each search and rates measured before. Estimates only.

The rates are of the optimised builds (docs/opt-cuda.md, docs/opt-cpu.md, docs/bench-macbook-metal.md, "A faster
search_metal"); the spends of docs/legacy.md, docs/p2wsh.md and docs/bench-macbook-metal.md ran on the builds before.

RTX 5090, the CUDA build of solver/search.cu (docs/opt-cuda.md):
  P2WSH      4.05 billion tries a second over a fixed 2^35 tries at level 80's lengths (3.36 billion for the build
             before, measured beside it; that build did 3.6 billion over whole spends another day)
  legacy     modes 7 and 8 at level 124's sizes: 4.34 billion nonce tries a second, and 624, 580 and 582 million subset
             tries a second for components 1, 2 and 3 in launches of 2^21, the size the search asks at that level.
             Taken here for every level

MacBook Pro M3, its 10-core GPU through Metal (search_metal; docs/bench-macbook-metal.md, "A faster search_metal"):
  P2WSH      51.2 million tries a second over 2^30 tries at level 72's lengths (38.9 million for the build before,
             whose spends at levels 64 and 68 gave 39.2 million)
  legacy     `legacy rate --solver solver/search_metal` at level 124: 53.3 million nonce tries a second, and 12.1, 12.0
             and 11.8 million subset tries a second

MacBook Pro M3, its 8 CPU cores, measured before the CPU builds were optimised (no ARM core measured since):
  P2WSH      the ARM build with the SHA-256 instructions (search_armsha_cpu): 16 to 18 million; 17 million taken here
  legacy     the Python search on 8 processes: 2.18 million, and 1.95, 1.80 and 1.70 million

Four cores of an Intel Xeon at 2.1 GHz with the SHA extensions and AVX-512, search_shani_cpu (docs/opt-cpu.md):
  P2WSH      42.1 million tries a second at level 64's lengths
  legacy     33.4 million nonce tries a second, and 7.19, 6.61 and 6.59 million subset tries a second, at level 124
"""
P2WSH_GPU, P2WSH_M3 = 4.05e9, 51.2e6
P2WSH_M3_CPU = 17e6
P2WSH_X86_CPU = 42.1e6
FOUR_GPU = (4.34e9, 624e6, 580e6, 582e6)
FOUR_M3_METAL = (53.3e6, 12.1e6, 12.0e6, 11.8e6)
FOUR_M3_PYTHON = (2.18e6, 1.95e6, 1.80e6, 1.70e6)
FOUR_X86_CPU = (33.4e6, 7.19e6, 6.61e6, 6.59e6)

# The machines measured above, for a choice of hardware: the P2WSH rate, and the four rates of Legacy PQSB (nonce,
# subsets 1, 2, 3). Each says which build the rates are of.
HARDWARE = {
    'rtx5090': dict(name='NVIDIA RTX 5090', build='the CUDA build (search)', p2wsh=P2WSH_GPU, legacy=FOUR_GPU),
    'm3-gpu': dict(name='Apple M3, 10-core GPU', build='the Metal build (search_metal)', p2wsh=P2WSH_M3, legacy=FOUR_M3_METAL),
    'm3-cpu': dict(name='Apple M3, 8 CPU cores', build='SegWit: the ARM build (search_armsha_cpu); Legacy: Python',
                   p2wsh=P2WSH_M3_CPU, legacy=FOUR_M3_PYTHON),
    'x86-cpu': dict(name='4 x86 cores with SHA extensions', build='the CPU build (search_shani_cpu)',
                    p2wsh=P2WSH_X86_CPU, legacy=FOUR_X86_CPU),
}


def seconds(mode, lock, rates):
    """Expected seconds to sign this lock at these rates: mode 'segwit' takes one rate, 'legacy' four."""
    if mode == 'segwit': return lock.owner_tries() / rates
    return sum(x / r for x, r in zip(lock.figures()['tries'], rates))


def p2wsh(lock):
    """(seconds on an RTX 5090, seconds on an M3's GPU through Metal)."""
    t = lock.owner_tries()
    return t / P2WSH_GPU, t / P2WSH_M3


def four(lock):
    """(seconds on an RTX 5090, seconds on an M3's GPU through Metal) for Legacy PQSB, at the rates measured at level
    124."""
    tries = lock.figures()['tries']
    return sum(x / r for x, r in zip(tries, FOUR_GPU)), sum(x / r for x, r in zip(tries, FOUR_M3_METAL))


def when(s):
    """A time, rounded for a table."""
    if s < 1: return 'under a second'
    if s < 120: return f'{s:.0f} s'
    if s < 7200: return f'{s / 60:.0f} min'
    if s < 3 * 86400: return f'{s / 3600:.1f} h'
    if s < 2 * 365 * 86400: return f'{s / 86400:.0f} days'
    return f'{s / 365 / 86400:.0f} years'

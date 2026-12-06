"""Bitcoin Core's consensus library, through verifier/, and a regtest node."""
import base64
import json
import os
import shutil
import subprocess
import tempfile
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
VERIFIER = os.path.join(ROOT, 'verifier', 'target', 'release', 'qsb_verify')


def consensus(spend_hex, funding_hex, vout, index=0):
    """True if libbitcoinconsensus accepts input `index` with every consensus rule before Taproot, False if not, None
    if verifier/ is not built (cargo build --release in verifier/). No relay rule is applied."""
    if not os.path.exists(VERIFIER): return None
    from .tx import parse_tx
    value, spk = parse_tx(bytes.fromhex(funding_hex)).outputs[vout]
    out = subprocess.run([VERIFIER], input=f'{spk.hex()} {value} {spend_hex} {index}\n', capture_output=True, text=True).stdout.strip()
    if out not in ('0', '1'): raise RuntimeError('unexpected verifier output: ' + out)
    return out == '1'



def consensus_output(spend_hex, spk, value, index=0):
    """consensus() for an output given by its script and amount, without the transaction that made it."""
    if not os.path.exists(VERIFIER): return None
    out = subprocess.run([VERIFIER], input=f'{spk.hex()} {value} {spend_hex} {index}\n', capture_output=True, text=True).stdout.strip()
    if out not in ('0', '1'): raise RuntimeError('unexpected verifier output: ' + out)
    return out == '1'


def bitcoind():
    for d in (os.environ.get('BITCOIN_BIN'),):
        if d and os.path.exists(os.path.join(d, 'bitcoind')): return os.path.join(d, 'bitcoind')
    path = shutil.which('bitcoind')
    if not path: raise SystemExit('bitcoind not found: set BITCOIN_BIN to the directory that holds it')
    return path


class Node:
    """A throwaway regtest node with a funded wallet."""

    def __init__(self, port=18765, extra=()):
        self.dir = tempfile.mkdtemp(prefix='qsb2-regtest-')
        self.port = port
        self.proc = subprocess.Popen([bitcoind(), '-regtest', f'-datadir={self.dir}', f'-rpcport={port}', '-listen=0',
                                      '-server=1', '-fallbackfee=0.0002', '-printtoconsole=0', *extra],
                                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        cookie = os.path.join(self.dir, 'regtest', '.cookie')
        self.wallet = None
        for _ in range(240):
            if os.path.exists(cookie):
                try:
                    self.auth = base64.b64encode(open(cookie, 'rb').read()).decode()
                    self.call('getblockcount'); break
                except Exception:
                    pass
            time.sleep(0.25)
        else:
            self.stop(); raise SystemExit('bitcoind did not start')
        self.call('createwallet', 'w'); self.wallet = 'w'
        self.addr = self.call('getnewaddress')
        self.call('generatetoaddress', 110, self.addr)

    def call(self, method, *params):
        import http.client                           # here, not at the top: only a node needs it, and it takes 17 ms to load
        c = http.client.HTTPConnection('127.0.0.1', self.port, timeout=600)
        c.request('POST', f'/wallet/{self.wallet}' if self.wallet else '/',
                  json.dumps({'method': method, 'params': list(params), 'id': 1}),
                  {'Authorization': 'Basic ' + self.auth, 'Content-Type': 'application/json'})
        r = json.loads(c.getresponse().read())
        if r.get('error'): raise RuntimeError(f"{method}: {r['error']['message']}")
        return r['result']

    def spk(self, addr):
        return bytes.fromhex(self.call('getaddressinfo', addr)['scriptPubKey'])

    def stop(self):
        try: self.call('stop')
        except Exception: pass
        try: self.proc.wait(timeout=30)
        except Exception: self.proc.kill()
        shutil.rmtree(self.dir, ignore_errors=True)


def verdict(r):
    return 'accepted' if r['allowed'] else 'refused, ' + r.get('reject-reason', '?')

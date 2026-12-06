"""A small JSON-RPC client for one's own Bitcoin Core node, with cookie authentication. Standard library only.

The node's RPC stays on localhost: the explorer's scanner (qsb2/scan.py) is the only thing that talks to it. The
credentials are read from Bitcoin Core's cookie file each time the node refuses them (a restarted node writes a new
cookie) and are never printed, logged or written anywhere.
"""
import base64
import json
import os
import sys
import urllib.error
import urllib.request
from decimal import Decimal

# chain: (the datadir's subdirectory that holds .cookie, the default RPC port)
CHAINS = {'main': ('', 8332), 'test': ('testnet3', 18332), 'testnet4': ('testnet4', 48332), 'signet': ('signet', 38332),
          'regtest': ('regtest', 18443)}


def default_datadir():
    home = os.path.expanduser('~')
    if sys.platform == 'darwin': return os.path.join(home, 'Library', 'Application Support', 'Bitcoin')
    if os.name == 'nt': return os.path.join(os.environ.get('APPDATA', home), 'Bitcoin')
    return os.path.join(home, '.bitcoin')


def cookie_path(datadir=None, chain='main'):
    return os.path.join(datadir or default_datadir(), CHAINS[chain][0], '.cookie')


class RPCError(Exception):
    def __init__(self, method, code, message):
        super().__init__(f'{method}: {message} (code {code})')
        self.code, self.message = code, message


class RPC:
    """call(method, *params) -> result. Numbers with a fraction come back as Decimal, so amounts in BTC convert to
    satoshis exactly (sats())."""

    def __init__(self, url=None, cookie=None, datadir=None, chain='main', timeout=300):
        self.url = url or f'http://127.0.0.1:{CHAINS[chain][1]}'
        self.cookie = cookie or cookie_path(datadir, chain)
        self.timeout = timeout
        self._auth = None

    def _load_auth(self):
        try:
            with open(self.cookie, 'rb') as f: raw = f.read().strip()
        except OSError as e:
            raise SystemExit(f'cannot read the cookie file {self.cookie}: {e.strerror}. Is bitcoind running with this '
                             'datadir, and can this user read it?')
        self._auth = 'Basic ' + base64.b64encode(raw).decode()

    def call(self, method, *params):
        if self._auth is None: self._load_auth()
        body = json.dumps({'jsonrpc': '1.0', 'id': 'qsb2', 'method': method, 'params': list(params)}).encode()
        for attempt in (0, 1):
            req = urllib.request.Request(self.url, body, {'Content-Type': 'application/json', 'Authorization': self._auth})
            try:
                with urllib.request.urlopen(req, timeout=self.timeout) as r: data = r.read()
                break
            except urllib.error.HTTPError as e:
                if e.code == 401 and attempt == 0:           # the node restarted and wrote a new cookie
                    self._load_auth(); continue
                if e.code == 401: raise SystemExit(f'the node refused the cookie of {self.cookie}')
                data = e.read()                              # Bitcoin Core answers RPC errors with 404 or 500 and a JSON body
                if not data: raise RPCError(method, e.code, f'HTTP {e.code}')
                break
            except urllib.error.URLError as e:
                raise ConnectionError(f'no answer from the node at {self.url}: {e.reason}') from None
        r = json.loads(data, parse_float=Decimal)
        if r.get('error'): raise RPCError(method, r['error'].get('code'), r['error'].get('message'))
        return r['result']

    def batch(self, calls):
        """[(method, *params)] in one request; each result, or None where that call failed."""
        if not calls: return []
        if self._auth is None: self._load_auth()
        body = json.dumps([{'jsonrpc': '1.0', 'id': k, 'method': c[0], 'params': list(c[1:])} for k, c in enumerate(calls)]).encode()
        for attempt in (0, 1):
            req = urllib.request.Request(self.url, body, {'Content-Type': 'application/json', 'Authorization': self._auth})
            try:
                with urllib.request.urlopen(req, timeout=self.timeout) as r: data = r.read()
                break
            except urllib.error.HTTPError as e:
                if e.code == 401 and attempt == 0: self._load_auth(); continue
                raise RPCError('batch', e.code, f'HTTP {e.code}') from None
            except urllib.error.URLError as e:
                raise ConnectionError(f'no answer from the node at {self.url}: {e.reason}') from None
        out = [None] * len(calls)
        for r in json.loads(data, parse_float=Decimal):
            if not r.get('error'): out[r['id']] = r['result']
        return out


def sats(btc):
    """An amount in BTC (a Decimal, or an int or str) as an int of satoshis, exactly."""
    return int(Decimal(str(btc)) * 100_000_000)

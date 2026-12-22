"""Read directly attributable DeepSeek v4 request counts, never daily account totals."""
import json
import os
import re
import selectors
import stat
import subprocess
import time


_UUID = re.compile(r'[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}')
_MODELS = re.compile(r'deepseek-v[1-9]\d?(?:\.\d{1,2})?-(?:flash|pro)')
_EVENT = re.compile(rb'^\{"type":"([A-Za-z0-9_/-]+)","seq":(\d+),"time":(\d+),"data":')
_MAX_INPUT = 12 * 1024 * 1024
_MAX_OUTPUT = 48 * 1024 * 1024
_ZSTD = next((exe for exe in ('/usr/bin/zstd', '/opt/homebrew/bin/zstd', '/usr/local/bin/zstd')
              if os.access(exe, os.X_OK)), None)


def _read(path, deadline):
    """Bound compressed bytes, decoder memory, output and elapsed time. Never write to disk."""
    if path.resolve() != path or not path.is_file() or not _ZSTD:
        raise ValueError
    with open(path, 'rb', opener=lambda p, flags: os.open(p, flags | os.O_NOFOLLOW | os.O_NONBLOCK)) as src:
        before = os.fstat(src.fileno())
        if not stat.S_ISREG(before.st_mode) or not 0 < before.st_size <= _MAX_INPUT:
            raise ValueError
        data = bytearray()
        with subprocess.Popen([_ZSTD, '-dqc', '-M32MB'], stdin=src, stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL, env={'PATH': '/usr/bin:/bin'}) as proc:
            try:
                with selectors.DefaultSelector() as sel:
                    sel.register(proc.stdout, selectors.EVENT_READ)
                    while True:
                        if time.monotonic() >= deadline or not sel.select(deadline - time.monotonic()):
                            raise TimeoutError
                        chunk = os.read(proc.stdout.fileno(), 65536)
                        if not chunk:
                            break
                        if len(data) + len(chunk) > _MAX_OUTPUT:
                            raise ValueError
                        data.extend(chunk)
                if proc.wait(timeout=max(0, deadline - time.monotonic())):
                    raise ValueError
            finally:
                if proc.poll() is None:
                    proc.kill()
        after = path.stat()
        if (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns) != (
                after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns):
            raise ValueError
        return data


def _part(data, start, end):
    message, u = data['message'], data.get('usage') or {}
    source = message.get('source') or {}
    # DSH v4 reports cache misses as inputTokens. DeepSeek prompt tokens include hits.
    miss, hit, write, out, total = (u.get(k) for k in (
        'inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens', 'totalTokens'))
    if (not all(type(n) is int and 0 <= n < 2**53 for n in (miss, hit, write, out, total))
            or not total or write != 0 or total != miss + hit + out
            or message.get('role') != 'assistant' or source.get('kind') != 'model'
            or source.get('provider') != 'deepseek-official'):
        return None
    model = source.get('model')
    # Unknown models can still contribute verified token counts, never a guessed price.
    if not isinstance(model, str) or not _MODELS.fullmatch(model):
        model = None
    return dict(model=model, input=miss+hit, cached=hit, output=out, maxInput=miss+hit,
                at=start, endAt=end)


def _lines(blob):
    # Avoid building a list of every line, especially for corrupted streams.
    start = 0
    while start < len(blob):
        stop = blob.find(b'\n', start)
        if stop < 0:
            stop = len(blob)
        yield blob[start:stop]
        start = stop+1


def _turns(blob, native):
    """Keep just the usage and step interval. Incomplete final turns are never returned."""
    lines = _lines(blob)
    head = json.loads(next(lines, b'{}'))
    if (head.get('type') != 'session' or head.get('version') != 4 or head.get('id') != native
            or head.get('delegationDepth') != 0 or head.get('isSeeded') is not False):
        return []
    seen, ids, turns = set(), set(), []
    active, step, previous = None, None, 0
    for seq, line in enumerate(lines):
        # DSH writes a compact event header. Skip prompt and tool bodies entirely.
        header = _EVENT.match(line, 0, 256)
        if header:
            kind, ordinal, now = header[1].decode('ascii'), int(header[2]), int(header[3])
        else:
            event = json.loads(line)
            kind, ordinal, now = event['type'], event['seq'], event['time']
        if type(now) is not int or now < previous or type(ordinal) is not int or ordinal != seq:
            raise ValueError
        previous = now
        if kind not in ('turn/start', 'step/start', 'assistant/message', 'step/end', 'turn/end'):
            continue
        data = (json.loads(line) if header else event)['data']
        turn = data['turn']
        if type(turn) is not int:
            raise ValueError
        if kind == 'turn/start':
            if active is not None or turn in seen:
                raise ValueError
            seen.add(turn)
            active, started, parts = turn, now, []
            continue
        if turn != active:
            raise ValueError
        if kind == 'turn/end':
            if step is None and parts and all(parts) and data['reason'].get('kind') == 'completed':
                turns.append((started, now, parts))
            active, step = None, None
            continue
        n = data['step']
        if type(n) is not int:
            raise ValueError
        if kind == 'step/start':
            if step is not None or n != len(parts)+1:
                raise ValueError
            step, at, part, delivered = n, now, None, False
        elif n != step:
            raise ValueError
        elif kind == 'assistant/message':
            identity = data['message']['id']
            if delivered or not isinstance(identity, str) or not identity or identity in ids:
                raise ValueError
            ids.add(identity)
            delivered, part = True, _part(data, at, now)
        else:
            parts.append(part)
            step = None
    return turns


def enrich(db, rows, home):
    """Require an exclusive native ID and a one-to-one enclosed Orca interval."""
    by_session = {}
    for row in rows.values():
        if row.get('provider') in ('dsh', 'deepseek'):
            by_session.setdefault(row['session'], []).append(row)
    root = home / '.dsh/sessions'
    if not by_session or not _ZSTD or not root.is_dir() or root.resolve() != root:
        return
    # A resumed DSH thread may repeat the same native handle. Count it once.
    owners = {}
    # Project only matching handle IDs. An owner outside the requested sessions
    # may veto an ambiguous match without disclosing its account or messages.
    query = """
        WITH handles AS (
          SELECT s.session_id AS sid, json_extract(h.value,'$.handle.nativeId') AS native
          FROM agent_session_records s, json_each(s.record_json,'$.providerHandleChain') h
          WHERE json_extract(h.value,'$.handle.transport')='acp'
            AND json_extract(h.value,'$.handle.agent') IN ('dsh','deepseek')
        )
        SELECT min(sid),native FROM handles
        GROUP BY native HAVING count(distinct sid)=1 AND min(sid) IN (%s)
    """ % ','.join('?' for _ in by_session)
    for session, native in db.execute(query, list(by_session)):
        if isinstance(native, str) and _UUID.fullmatch(native):
            owners.setdefault(native, set()).add(session)
    deadline = time.monotonic()+1.8
    folders = [p for p in root.iterdir() if not p.is_symlink() and p.is_dir()]
    claims = {}
    for native, sessions in owners.items():
        if len(sessions) != 1 or not sessions.intersection(by_session):
            continue
        if time.monotonic() >= deadline:
            break
        session = next(iter(sessions))
        files = [p/native/'session.v4.jsonl.zstd' for p in folders if not (p/native).is_symlink()
                 and (p/native/'session.v4.jsonl.zstd').is_file()]
        if len(files) != 1 or files[0].is_symlink():
            continue
        try:
            turns = _turns(_read(files[0], deadline), native)
        except (OSError, ValueError, KeyError, TypeError, AttributeError, RecursionError, subprocess.TimeoutExpired):
            continue
        for start, end, parts in turns:
            matches = [r for r in by_session[session] if r['start'] <= end
                       and (r.get('end') is None or r['end'] >= start)]
            if len(matches) != 1:
                continue
            row = matches[0]
            if (row.get('completed') is True and row.get('tokens') is None and type(row.get('end')) is int
                    and row['start'] <= start <= end <= row['end']):
                claims.setdefault(id(row), []).append((row, parts))
    for candidates in claims.values():
        if len(candidates) == 1:
            row, parts = candidates[0]
            total = sum(p['input'] + p['output'] for p in parts)
            if 0 < total < 2**53:
                row.update(tokens=total, breakdown=parts)

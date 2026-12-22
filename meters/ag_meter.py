"""Read local Orca Antigravity request counters, never chat payloads or account files."""
import re
import sqlite3
from collections import defaultdict
from contextlib import closing

_UUID = re.compile(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}')
_FOLDER = re.compile(r'[0-9a-f]{32}')
# Verified generation enums and the *native* aliases, not API billing names.
_MODELS = {1532: (b'gemini-4-neon', 24), 1533: (b'gemini-4-neon-h', 24),
           1525: (b'gemini-4-hydrogen', 24), 1402: (b'claude-opus-5-5-high', 26)}
_ERRORS = (OSError, sqlite3.Error, ValueError, TypeError, LookupError, OverflowError, RuntimeError)


def _uint(buf, i=0):
    value = 0
    for shift in range(0, 70, 7):
        b = buf[i]
        value |= (b & 127) << shift
        i += 1
        if b < 128:
            if value > 2**64 - 1:
                break
            return value, i
    raise ValueError


def _fields(buf, wanted):
    """Read only specified singular protobuf fields. Skip all unneeded bodies by length."""
    if not isinstance(buf, (bytes, memoryview)):
        raise ValueError
    buf = memoryview(buf)
    out, i = {}, 0
    while i < len(buf):
        tag, i = _uint(buf, i)
        k, wire = tag >> 3, tag & 7
        if k < 1 or k >= 2**29:
            raise ValueError
        if wire == 0:
            value, i = _uint(buf, i)
        elif wire == 2:
            size, i = _uint(buf, i)
            value = buf[i:i + size]
            i += size
        elif wire in (1, 5) and k not in wanted:
            i += 8 if wire == 1 else 4
            continue
        else:
            raise ValueError
        if k in wanted:
            if k in out:
                raise ValueError
            out[k] = value
    if i != len(buf):
        raise ValueError
    return out


def _stamp(buf):
    ts = _fields(buf, (1, 2))
    ns = ts.get(2, 0)
    if type(ts[1]) is not int or type(ns) is not int or ns >= 10**9:
        raise ValueError
    return ts[1] * 1000 + ns // 10**6


def _generation(data):
    # gen_metadata: step indices, originating action, model + per-request statistics.
    record = _fields(data, (1, 2, 4, 10))
    source = _fields(record[1], (3, 4, 19))
    if 2 not in record and record.get(10) == 1 and 19 not in source:
        # A terminal marker with no step and only the model enum has no usage.
        if _fields(source[4], range(1, 13)) == {1: source[3]}:
            return None
    step, _ = _uint(record[2])
    name, backend = _MODELS[source[3]]
    if source[19] != name:
        raise ValueError
    # In this schema field 2 excludes field 5 (cache hits), field 3 includes
    # both output components. Refuse unknown cache writes and schema changes.
    usage = _fields(source[4], (1, 2, 3, 4, 5, 6, 7, 9, 10))
    fresh, cached, out = usage[2], usage.get(5, 0), usage[3]
    reasoning, answer = usage.get(9, 0), usage.get(10, 0)
    if (usage[1] != source[3] or usage.get(4, 0) or usage.get(6) != backend or
            any(type(n) is not int or n > 100000000 for n in (fresh, cached, out, reasoning, answer)) or
            not fresh + cached or not out or reasoning + answer != out or
            not isinstance(usage[7], memoryview) or not 1 <= len(usage[7]) <= 128):
        raise ValueError
    part = dict(model=name.decode('ascii'), input=fresh + cached, cached=cached,
                output=out, maxInput=fresh + cached)
    return step, bytes(usage[7]), record[4], source[4], part


def _read(db, cascade):
    if db.execute('SELECT cascade_id FROM trajectory_meta LIMIT 2').fetchall() != [(cascade,)]:
        return []
    gens, seen = {}, set()
    for (data,) in db.execute('SELECT data FROM gen_metadata'):
        generation = _generation(data)
        if not generation:
            continue
        idx, request, origin, counts, part = generation
        if idx in gens or request in seen:
            raise ValueError
        seen.add(request)
        gens[idx] = (origin, counts, part)
    groups = []
    # 14 starts a user input. 15 is a generation. The generation step must
    # match the generation record by step index, action and exact counter block.
    for idx, kind, status, meta in db.execute(
            'SELECT idx, step_type, status, metadata FROM steps WHERE step_type IN (14,15) ORDER BY idx'):
        step = _fields(meta, (1, 8, 9, 12))
        at = _stamp(step[1])
        if kind == 14:
            if not isinstance(step[12], memoryview) or len(step[12]) != 36:
                raise ValueError
            action = step[12]
            current = dict(start=at, end=at, ok=status == 3, parts=[])
            groups.append(current)
            continue
        if not groups or status != 3:
            raise ValueError
        origin, counts, part = gens.pop(idx)
        end = _stamp(step[8])
        if (origin != action or step[12] != action or counts != step[9] or
                not current['start'] <= at <= end):
            raise ValueError
        current['end'] = max(current['end'], end)
        current['parts'].append(part)
    return [] if gens else groups


def _stable(path):
    # A live WAL is safe only through SQLite's existing shared read index.
    # Never create missing sidecars or treat an active WAL as immutable.
    wal, shm, journal = (path.with_name(path.name + suffix) for suffix in ('-wal', '-shm', '-journal'))
    if path.is_symlink() or any(s.is_symlink() or (s.exists() and not s.is_file())
                               for s in (wal, shm, journal)):
        raise ValueError
    if journal.exists() and journal.stat().st_size:
        raise ValueError
    live = wal.exists() and wal.stat().st_size > 0
    if live and (wal.stat().st_size < 32 or not shm.exists() or shm.stat().st_size < 32768):
        raise ValueError
    info = path.stat()
    if not path.is_file() or info.st_size > 512 * 1024 * 1024:
        raise ValueError
    if live:
        return 'live', info.st_ino, wal.stat().st_ino, shm.stat().st_ino
    return 'static', info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def _measure(path, cascade):
    before = _stable(path)
    mode = '?mode=ro' if before[0] == 'live' else '?mode=ro&immutable=1'
    with closing(sqlite3.connect(path.as_uri() + mode, uri=True, timeout=0.2)) as db:
        db.execute('PRAGMA trusted_schema=OFF')
        db.execute('PRAGMA query_only=ON')
        db.execute('BEGIN')
        groups = _read(db, cascade)
    return groups if before == _stable(path) else []


def enrich(db, rows, home):
    """Accept completed, uniquely matched Orca turns. Keep native IDs private."""
    candidates = defaultdict(list)
    for row in rows.values():
        if row.get('provider') not in ('antigravity', None) or not row.get('completed'):
            continue
        turn = row.get('turn')
        if not isinstance(turn, str):
            continue
        prefix, sep, tail = turn.partition(':')
        cascade, marker, rest = tail.partition(':')
        if prefix == 'p' and sep and marker and rest and _UUID.fullmatch(cascade):
            candidates[cascade].append(row)
    if not candidates:
        return
    base = home / 'Library/Application Support/orca/agy-sessions'
    paths = defaultdict(list)
    try:
        if base.resolve() != base:
            return
        for folder in base.iterdir():
            if not _FOLDER.fullmatch(folder.name) or folder.is_symlink():
                continue
            directory = folder / 'conversations'
            if directory.is_symlink() or not directory.is_dir():
                continue
            for f in directory.glob('*.db'):
                if f.stem in candidates and not f.is_symlink():
                    paths[f.stem].append(f)
    except _ERRORS:
        return
    for cascade, turns in candidates.items():
        if len(paths[cascade]) != 1 or len({t['session'] for t in turns}) != 1:
            continue
        try:
            groups = _measure(paths[cascade][0], cascade)
        except _ERRORS:
            continue
        matched = defaultdict(list)
        for g in groups:
            # Overlapping Orca end markers can span a second input. Require the
            # whole sequence of generation steps to belong to exactly one turn.
            for i, t in enumerate(turns):
                if t['start'] <= g['start'] <= g['end'] <= t['end']:
                    matched[i].append(g)
        for i, gs in matched.items():
            if len(gs) != 1:
                continue
            g = gs[0]
            if not g['ok'] or not g['parts'] or sum(g in vs for vs in matched.values()) != 1:
                continue
            t = turns[i]
            t['provider'] = 'antigravity'
            t['tokens'] = sum(x['input'] + x['output'] for x in g['parts'])
            t['breakdown'] = g['parts']

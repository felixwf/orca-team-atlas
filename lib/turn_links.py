"""Read just turn intervals by session, without exposing any journal identifiers."""
import json
import re
import sqlite3
import sys
from contextlib import closing
from pathlib import Path

UUID = re.compile(r'[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}')
LIMIT = 20000


def read(sessions):
    if not isinstance(sessions, list) or not 1 <= len(sessions) <= 500:
        return []
    if not all(isinstance(s, str) and UUID.fullmatch(s) for s in sessions):
        return []
    slots = {session: i for i, session in enumerate(sessions)}
    if len(slots) != len(sessions):
        return []
    path = Path.home().resolve() / 'Library/Application Support/orca/agent-session-domain.db'
    if not path.is_file() or path.resolve() != path:
        return []
    wal, shm, journal = [path.with_name(path.name + s) for s in ('-wal', '-shm', '-journal')]
    if any(s.is_symlink() or (s.exists() and not s.is_file()) for s in (wal, shm, journal)):
        return []
    if journal.exists() and journal.stat().st_size:
        return []
    if wal.exists() and wal.stat().st_size and (not shm.exists() or shm.stat().st_size < 32768):
        return []
    live = wal.exists() and shm.exists()
    before = (path.stat().st_ino, path.stat().st_mtime_ns)
    uri = path.as_uri() + ('?mode=ro' if live else '?mode=ro&immutable=1')
    query = """
        SELECT session_id, json_extract(payload_json,'$.body.startedAt'),
               json_extract(payload_json,'$.body.completedAt'),
               json_extract(payload_json,'$.body.state')='completed'
        FROM journal_items
        WHERE kind='turn' AND session_id IN (%s)
        LIMIT ?
        """ % ','.join('?' for _ in sessions)
    rows = []
    with closing(sqlite3.connect(uri, uri=True, timeout=0.2)) as conn:
        conn.execute('PRAGMA trusted_schema=OFF')
        conn.execute('PRAGMA query_only=ON')
        for session, start, end, ok in conn.execute(query, [*sessions, LIMIT + 1]):
            if len(rows) >= LIMIT:
                return []
            rows.append([slots[session], start, end, ok == 1])
    if not live and ((wal.exists() and wal.stat().st_size) or
                     (path.stat().st_ino, path.stat().st_mtime_ns) != before):
        return []
    return rows


if __name__ == '__main__':
    try:
        print(json.dumps(read(json.loads(sys.stdin.buffer.read(32768))), separators=(',', ':')))
    except (OSError, sqlite3.Error, TypeError, KeyError, ValueError, RuntimeError):
        print('[]')

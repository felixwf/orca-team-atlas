"""Local, read-only Orca turn meter. No prompts, account data or paths leave this process."""
import json
import re
import sqlite3
import sys
from pathlib import Path

# -I ignores environment and user modules. Only import local, shipped readers.
sys.path.append(str(Path(__file__).resolve().parent))
import ag_meter
import dsh_meter
import kimi_meter

HOME = Path.home().resolve()
ORCA = HOME / 'Library/Application Support/orca'
UUID = re.compile(r'[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}')
EVENT = re.compile(br'^\{"timestamp":"[^"]+",(?:"ordinal":\d+,)?"type":"event_msg","payload":\{"type":"(task_started|task_complete|turn_aborted|token_count)"')
TURN = re.compile(br'"turn_id":"([a-fA-F0-9-]{36})"')
CONTEXT = re.compile(br'^\{"timestamp":"[^"]+",(?:"ordinal":\d+,)?"type":"turn_context","payload":\{"turn_id":"([a-fA-F0-9-]{36})"')
MODEL = re.compile(br',"model":"((?:gpt-[0-9]|o[0-9]|codex-)[a-zA-Z0-9.-]{0,55})"')


def breakdown(info, previous, model):
    """One row per request; cached input and reasoning are subsets, not extra tokens."""
    if not model:
        return None
    last, cumulative = info['last_token_usage'], info['total_token_usage']
    for field in ('input_tokens', 'cached_input_tokens', 'output_tokens',
                  'reasoning_output_tokens', 'cache_write_input_tokens'):
        optional = field in ('reasoning_output_tokens', 'cache_write_input_tokens')
        value = last.get(field, 0 if optional else None)
        now = cumulative.get(field, 0 if optional else None)
        before = previous.get(field, 0 if optional or not previous else None)
        if any(type(n) is not int or n < 0 for n in (value, now, before)) or before + value != now:
            return None
    inp, cached, out = last['input_tokens'], last['cached_input_tokens'], last['output_tokens']
    write, reasoning = last.get('cache_write_input_tokens', 0), last.get('reasoning_output_tokens', 0)
    if (inp + out != last['total_tokens'] or cached + write > inp or reasoning > out or
            (reasoning and info.get('last_usage_includes_reasoning') is not True)):
        return None
    row = dict(model=model, input=inp, cached=cached, output=out, maxInput=inp)
    if write:
        row['write'] = write
    return row


def measure(file, wanted):
    # Inspect only event headers, model identity and usage. Never decode a context or reply body.
    result, seen = {}, set()
    active, prev, amount = None, 0, 0
    previous, model, parts = {}, None, None
    with file.open('rb') as stream:
        for line in iter(lambda: stream.readline(16 * 1024 * 1024 + 1), b''):
            if len(line) > 16 * 1024 * 1024:
                raise ValueError
            event = EVENT.match(line, 0, 256)
            if not event:
                # Match metadata on the current turn only. No fallback to a session default.
                context = CONTEXT.match(line, 0, 256) if active in wanted else None
                if context:
                    match = MODEL.search(line, context.end(), 1024)
                    model = match[1].decode('ascii') if match and context[1].decode('ascii') == active else None
                continue
            kind = event[1]
            if kind == b'token_count':
                info = json.loads(line)['payload'].get('info')
                if not info:
                    continue
                total = info['total_token_usage']['total_tokens']
                delta = info['last_token_usage']['total_tokens']
                if type(total) is not int or type(delta) is not int:
                    return {}
                # Providers may re-emit the previous cumulative counters at the next turn.
                if total == prev:
                    continue
                if amount is not None and delta > 0 and total == prev + delta:
                    amount += delta
                    if parts is not None:
                        row = breakdown(info, previous, model)
                        if row:
                            parts.append(row)
                        else:
                            # Keep exact totals even if one request cannot be priced.
                            parts = None
                else:
                    amount = None
                previous = info['total_token_usage']
                prev = total
                continue
            match = TURN.search(line)
            turn = match[1].decode('ascii') if match else None
            if kind == b'task_started':
                active, amount = turn, 0
                model, parts = None, [] if turn in wanted else None
                if turn in seen:
                    result.pop(turn, None)
                    active = None
                seen.add(turn)
            else:
                if active == turn and turn in wanted and kind == b'task_complete' and amount:
                    result[turn] = (amount, parts or [])
                active, parts = None, None
    return result


def native_usage(db, rows):
    for reader, providers in ((kimi_meter, ('kimi',)), (dsh_meter, ('dsh', 'deepseek')),
                              (ag_meter, ('antigravity', None))):
        subset = {k: r.copy() for k, r in rows.items() if r['provider'] in providers}
        if not subset:
            continue
        try:
            reader.enrich(db, subset, HOME)
            for k, row in subset.items():
                n = row.get('tokens')
                if rows[k]['completed'] and type(n) is int and 0 < n < 2**53:
                    if reader is ag_meter and row.get('provider') == 'antigravity':
                        rows[k]['provider'] = 'antigravity'
                    rows[k]['tokens'] = n
                    if row.get('breakdown'):
                        rows[k]['breakdown'] = row['breakdown']
        except Exception:
            # A missing client, damaged log or changed schema affects only this reader.
            continue


def rollouts(folder, remaining=3):
    """Enumerate dated metadata only. Do not descend through links."""
    if folder.resolve() != folder or not folder.is_dir():
        return
    if not remaining:
        yield from folder.glob('rollout-*.jsonl')
        return
    expected = 4 if remaining == 3 else 2
    for child in folder.iterdir():
        if len(child.name) == expected and child.name.isdecimal() and not child.is_symlink():
            yield from rollouts(child, remaining-1)


def meter(request):
    sessions = request['sessions']
    since, until = request['since'], request['until']
    if not isinstance(sessions, list) or not 0 < len(sessions) <= 500 or not all(
            isinstance(s, str) and UUID.fullmatch(s) for s in sessions):
        return []
    if type(since) is not int or type(until) is not int or not 0 <= since <= until:
        return []
    path = ORCA / 'agent-session-domain.db'
    if path.resolve() != path or not path.is_file():
        return None
    for suffix in ('-shm', '-wal', '-journal'):
        side = path.with_name(path.name + suffix)
        if side.is_symlink() or (side.exists() and not side.is_file()):
            return None
    db = sqlite3.connect(path.as_uri() + '?mode=ro', uri=True, timeout=1)
    db.execute('PRAGMA trusted_schema=OFF')
    db.execute('PRAGMA query_only=ON')
    db.execute('PRAGMA temp_store=MEMORY')
    db.execute('BEGIN')
    # The immutable Orca turn item attaches exact Codex message metadata. Exclude subagents.
    query = """
        SELECT t.session_id,t.turn_id,t.item_id,t.epoch,
          json_extract(t.payload_json,'$.body.startedAt'),json_extract(t.payload_json,'$.body.completedAt'),
          json_extract(t.payload_json,'$.body.state'),json_extract(r.record_json,'$.provider'),
          m.codex_thread_id,m.codex_turn_id,
          CASE WHEN substr(t.turn_id,1,2)='p:' THEN
          (SELECT CASE WHEN count(distinct json_extract(p.value,'$.handle.agent'))=1
                  THEN min(json_extract(p.value,'$.handle.agent')) END
           FROM json_each(r.record_json,'$.providerHandleChain') p
           WHERE json_extract(p.value,'$.handle.nativeId')=substr(t.turn_id,3,instr(substr(t.turn_id,3),':')-1))
          END
        FROM journal_items t JOIN agent_session_records r ON r.session_id=t.session_id
        LEFT JOIN journal_items m ON m.session_id=t.session_id AND m.epoch=t.epoch AND
          m.turn_item_id=t.item_id AND m.kind='message' AND m.codex_thread_id IS NOT NULL
        WHERE t.kind='turn' AND t.session_id IN (%s)
        ORDER BY 5,1,3
    """ % ','.join('?' for _ in sessions)
    rows, refs, threads = {}, {}, {}
    try:
        for session, turn, item, epoch, start, end, state, provider, thread, cturn, native in db.execute(query, sessions):
            if type(start) is not int or start > until or (end and end < since):
                continue
            if len(rows) > 10000:
                return None
            key = session, epoch, item
            valid = state == 'completed' and type(end) is int and start <= end <= until
            if (turn or '').startswith('p:'):
                # A provider switch changes the session's current name retroactively.
                # Match the immutable native handle instead of re-labelling old usage.
                provider = native if native in ('dsh', 'deepseek', 'kimi', 'antigravity') else None
            rows[key] = dict(session=session, turn=turn or item, start=start, end=end or None,
                             provider=provider, tokens=None, completed=valid)
            if valid and provider == 'codex' and thread and UUID.fullmatch(thread) and cturn == turn:
                refs.setdefault(key, set()).add((thread, cturn))
                threads.setdefault(thread, set()).add(cturn)
        if len(rows) > 10000:
            return None
        native_usage(db, rows)
        for row in rows.values():
            row.pop('completed', None)
    finally:
        db.close()
    files = {t: [] for t in threads}
    root = HOME / '.codex/sessions'
    if threads:
        for file in rollouts(root):
            t = file.stem[-36:]
            if t in threads and file.stem.endswith('-' + t) and file.resolve() == file and file.is_file():
                files[t].append(file)
    usage = {}
    for thread, paths in files.items():
        if len(paths) != 1:
            continue
        try:
            if paths[0].stat().st_size > 256 * 1024 * 1024:
                continue
            for turn, amount in measure(paths[0], threads[thread]).items():
                usage[(thread, turn)] = amount
        except (OSError, ValueError, LookupError, TypeError, AttributeError, RecursionError):
            pass
    for key, ids in refs.items():
        if len(ids) != 1:
            continue
        pair = next(iter(ids))
        amount, parts = usage.get(pair, (None, []))
        rows[key]['tokens'] = amount
        if parts:
            rows[key]['breakdown'] = parts
    # A replayed Codex turn in two different Orca sessions is ambiguous.
    seen = {}
    for key, ids in refs.items():
        for pair in ids:
            seen.setdefault(pair, set()).add(key)
    for keys in seen.values():
        if len(keys) > 1:
            for key in keys:
                rows[key]['tokens'] = None
                rows[key].pop('breakdown', None)
    # The worker already has the selected session IDs. Echo only array indices
    # and per-invocation turn ordinals, not provider handles or native turn IDs.
    slots = {sid: n for n, sid in enumerate(sessions)}
    ordinals = {}
    for r in rows.values():
        sid = r.pop('session')
        r['slot'] = slots[sid]
        r['turn'] = str(ordinals.setdefault((sid, r['turn']), len(ordinals)))
        if r.get('provider') not in ('codex', 'antigravity', 'kimi', 'dsh', 'deepseek'):
            r['provider'] = None
    return list(rows.values())


if __name__ == '__main__':
    try:
        print(json.dumps(meter(json.load(sys.stdin))))
    except (OSError, ValueError, sqlite3.Error, LookupError, TypeError, AttributeError, OverflowError):
        print('null')

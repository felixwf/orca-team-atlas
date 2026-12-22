"""Read billed token counters only from uniquely matched Kimi Code main turns."""
import json
import re
from collections import Counter, defaultdict

# Orca encodes the native session and its own prompt ID in each Kimi turn ID.
# Kimi uses a different ID for its prompt. Join only an intact, unique native
# user turn wholly inside the Orca interval. Never bill overlapping task notices.
_NATIVE = re.compile(r'p:(session_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}):prompt%3A[0-9a-f-]{1,80}')
_MODEL = re.compile(r'kimi-code/(?:k[0-9]|kimi-)[a-z0-9.-]{0,48}')
_PROMPT = re.compile(br',"origin":\{"kind":"user"\},"promptId":"(msg_[a-zA-Z0-9]+)","turnId":([0-9]+),"trigger":"normal","time":([0-9]+)\}$')
_FIELDS = {'inputOther', 'inputCacheRead', 'inputCacheCreation', 'output'}


def _measure(usage, ended):
    steps = ended.get('modelSteps')
    if (ended.get('reason') != 'completed' or not usage or not isinstance(steps, list)
            or len(steps) != len(usage) or steps[-1].get('requestId') != ended.get('requestId')):
        return None
    parts, ids = [], []
    for i, (event, step) in enumerate(zip(usage, steps), 1):
        fields = event['usage']
        model = event['model']
        ident = step['requestId']
        if (event.get('usageScope') != 'turn' or set(fields) != _FIELDS
                or any(type(n) is not int or n < 0 for n in fields.values())
                or not 0 < sum(fields.values()) < 2 ** 53
                or not isinstance(ident, str) or not ident or step['step'] != i
                or not _MODEL.fullmatch(model) or model != 'kimi-code/' + step['model']):
            return None
        hit, write = fields['inputCacheRead'], fields['inputCacheCreation']
        inp = fields['inputOther'] + hit + write
        part = dict(model=model, input=inp, cached=hit, output=fields['output'], maxInput=inp)
        if write:
            part['write'] = write
        parts.append(part)
        ids.append(ident)
    return parts, ids


def _turns(file):
    pending = None
    with file.open('rb') as stream:
        for line in iter(lambda: stream.readline(16 * 1024 * 1024 + 1), b''):
            if len(line) > 16 * 1024 * 1024:
                raise ValueError
            if line.startswith(b'{"type":"turn.prompt"'):
                # The input may include entire documents. Never decode the body.
                pending = None
                meta = _PROMPT.search(line, max(0, len(line) - 384))
                if meta and line.startswith(b'{"type":"turn.prompt","agentId":"main","input":'):
                    prompt, number, start = meta[1].decode('ascii'), int(meta[2]), int(meta[3])
                    pending, usage, last, measured = prompt, [], start, None
                continue
            if not pending or not line.startswith((b'{"type":"usage.record"', b'{"type":"turn.ended"',
                                                    b'{"type":"prompt.completed"')):
                continue
            event = json.loads(line)
            if (event.get('agentId') != 'main' or type(event.get('time')) is not int
                    or event['time'] < last):
                pending = None
                continue
            last = event['time']
            if event['type'] == 'usage.record' and not measured:
                usage.append(event)
            elif event['type'] == 'turn.ended' and not measured and event.get('turnId') == number:
                measured = _measure(usage, event)
                if not measured:
                    pending = None
            else:
                if (measured and event['type'] == 'prompt.completed'
                        and event.get('promptId') == pending and event.get('reason') == 'completed'):
                    yield start, last, *measured
                pending = None


def enrich(db, rows, home):
    """Augment completed Orca rows in place. Only session-bound paths are eligible."""
    groups = defaultdict(list)
    for row in rows.values():
        if row.get('provider') != 'kimi' or row.get('tokens') is not None:
            continue
        match = _NATIVE.fullmatch(row.get('turn') or '')
        if match and row.get('completed') and type(row.get('end')) is int:
            groups[match[1]].append(row)
    root = home / '.kimi-code/sessions'
    if root.resolve() != root or not root.is_dir():
        return
    candidates, requests, matches = [], Counter(), Counter()
    for native, windows in groups.items():
        try:
            if len({r['session'] for r in windows}) != 1:
                continue
            files = []
            for folder in root.iterdir():
                if folder.is_symlink() or not folder.is_dir():
                    continue
                file = folder / native / 'agents/main/wire.jsonl'
                if file.resolve() == file and file.is_file():
                    files.append(file)
            if len(files) != 1 or files[0].stat().st_size > 128 * 1024 * 1024:
                continue
            turns = list(_turns(files[0]))
        except (OSError, RuntimeError, ValueError, TypeError, LookupError, AttributeError, RecursionError):
            continue
        for start, end, parts, ids in turns:
            requests.update(ids)
            inside = [r for r in windows if r['start'] <= start <= end <= r['end']]
            if len(inside) == 1:
                row = inside[0]
                matches[id(row)] += 1
                candidates.append((row, parts, ids))
    for row, parts, ids in candidates:
        if matches[id(row)] == 1 and all(requests[k] == 1 for k in ids):
            total = sum(p['input'] + p['output'] for p in parts)
            if 0 < total < 2 ** 53:
                row.update(tokens=total, breakdown=parts)

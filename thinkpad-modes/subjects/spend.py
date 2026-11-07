"""Spend tracker: daily Visa Cal pull into D1 and finance vault export."""
import datetime
import json
from pathlib import Path
import re

TITLE = 'SPEND TRACKER'
ORDER = 20
UNITS = ['spend-cal-pull.timer', 'spend-cal-pull.service']
# Written by the job itself; holds only timestamps, counts and an error category.
STATUS = Path.home() / '.local/state/spend-tracker/vault/projects/finance/data/sync-status.json'
ERROR_TYPE = re.compile(r'[A-Za-z0-9_.-]{1,40}')
STALE_HOURS = 36  # Daily timer plus random delay and catch-up slack.


def stamp(value):
    try:
        moment = datetime.datetime.fromisoformat(value)
        return moment if moment.tzinfo else moment.replace(tzinfo=datetime.timezone.utc)
    except (TypeError, ValueError):
        return None


def count(item, key):
    value = item.get(key) if isinstance(item, dict) else None
    return value if isinstance(value, int) and not isinstance(value, bool) else 0


def collect():
    try:
        data = json.loads(STATUS.read_text())
        cal = data.get('cal') or {}
        run = cal.get('last_run') or {}
        success = cal.get('last_success') or {}
    except (OSError, ValueError, AttributeError):
        return None
    if not all(isinstance(item, dict) for item in (cal, run, success)):
        return None
    error = run.get('error_type')
    return {'run_at': stamp(run.get('finished_at')), 'ok': bool(run.get('ok')),
            'error': error if isinstance(error, str) and ERROR_TYPE.fullmatch(error) else None,
            'failures': count(cal, 'failures_since_success'),
            'success_at': stamp(success.get('finished_at')),
            'counts': {k: count(success, k) for k in ('received', 'inserted', 'updated', 'removed')},
            'rows': count(data.get('rows'), 'total')}


def label(moment):
    return moment.astimezone().strftime('%d %b %H:%M') if moment else '--'


def render(data, ctx, add):
    service = ctx['units'].get('spend-cal-pull.service', {})
    timer = ctx['units'].get('spend-cal-pull.timer', {})
    now = datetime.datetime.now(datetime.timezone.utc)
    stale = not data or not data['success_at'] or now - data['success_at'] > datetime.timedelta(hours=STALE_HOURS)
    if service.get('ActiveState') in ('active', 'activating'):
        status, tone = 'RUNNING', 0
    elif service.get('ActiveState') == 'failed' or service.get('Result', 'success') != 'success':
        status, tone = 'FAILED', 3
    elif timer.get('ActiveState') != 'active':
        status, tone = 'NO TIMER', 2
    elif stale or data['failures'] or not data['ok']:
        status, tone = 'CHECK', 2
    else:
        status, tone = 'HEALTHY', 1
    add(f'  Cal pull     {status:10} next {timer.get("NextElapseUSecRealtime") or "--"}', tone)
    if not data:
        add('    No readable sync status yet', 2)
        return
    result = 'OK' if data['ok'] else 'FAILED' + (f' ({data["error"]})' if data['error'] else '')
    add(f'    Last run {result}  {label(data["run_at"])}    failures since success {data["failures"]}',
        0 if data['ok'] else 3)
    c = data['counts']
    add(f'    Last success {label(data["success_at"])}  received {c["received"]}  inserted {c["inserted"]}'
        f'  updated {c["updated"]}  removed {c["removed"]}    rows {data["rows"]}', 2 if stale else 0)

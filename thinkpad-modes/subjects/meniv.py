"""Meniv CRM: production error collector, nightly bug worker, morning email."""
from contextlib import closing
import datetime
import json
from pathlib import Path
import sqlite3
import time

try:
    from modes import REPORT_ERROR_CODES
except ImportError:
    REPORT_ERROR_CODES = ()

TITLE = 'MENIV CRM'
ORDER = 10
UNITS = ['thinkpad-server.target', 'thinkpad-error-collector.service',
         'thinkpad-bug-worker.service', 'thinkpad-morning-report.service',
         'thinkpad-bug-worker.timer', 'thinkpad-morning-report.timer']
HOME = Path.home()
STATE = HOME / '.local/state/thinkpad-modes'
OUTCOMES = ('pr-open', 'pr-recovered', 'needs-clarification', 'failed-retryable', 'other')


def archive_health():
    path = HOME / '.local/state/meniv-bug-worker/error-archive/errors.sqlite'
    try:
        with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True, timeout=.2)) as db:
            # Only collector health counters: never read the events table.
            row = db.execute('SELECT lastPageAt, running, reconnects FROM health '
                             'WHERE deployment=?', ('tremendous-avocet-15',)).fetchone()
        if row:
            return {'age': max(0, time.time() - (row[0] or 0) / 1000),
                    'running': bool(row[1]), 'reconnects': int(row[2])}
    except (sqlite3.Error, OSError, ValueError):
        pass
    return None


def record(name):
    try:
        data = json.loads((STATE / f'{name}-latest.json').read_text())
        return {'status': data.get('status') if data.get('status') in ('running', 'success', 'issues', 'failed') else 'unknown',
                'started': float(data.get('started', 0)), 'finished': float(data.get('finished', 0)),
                'counts': {k: int(data.get('counts', {}).get(k, 0)) for k in OUTCOMES},
                'error_code': data.get('error_code') if data.get('error_code') in REPORT_ERROR_CODES else None}
    except (OSError, ValueError, TypeError, AttributeError):
        return None


def collect():
    return {'archive': archive_health(), 'worker': record('worker'), 'report': record('report')}


def time_label(stamp):
    return datetime.datetime.fromtimestamp(stamp).strftime('%d %b %H:%M') if stamp else '--'


def render(data, ctx, add):
    u = ctx['units']
    collector = u.get('thinkpad-error-collector.service', {})
    health = data['archive']
    good = collector.get('ActiveState') == 'active' and health and health['running'] and health['age'] < 90
    label = 'HEALTHY' if good else ('STOPPED' if not ctx['server'] else 'CHECK')
    age = f"last heartbeat {health['age']:.0f}s ago, reconnects {health['reconnects']}" if health else 'no archive heartbeat'
    add(f'  Collector    {label:10} {age}', 1 if good else (2 if ctx['server'] else 0))
    for name, label in [('bug-worker', 'Bug worker'), ('morning-report', 'Morning mail')]:
        item = u.get(f'thinkpad-{name}.service', {})
        timer = u.get(f'thinkpad-{name}.timer', {})
        active = item.get('ActiveState', 'unknown')
        failed = active == 'failed' or item.get('Result', 'success') != 'success'
        status = 'FAILED' if failed else ('RUNNING' if active in ('active', 'activating') else 'WAITING')
        if not ctx['server']:
            status = 'STOPPED'
        elif not ctx['armed'] and status == 'WAITING':
            status = 'HELD'
        elif timer.get('ActiveState') != 'active' and status == 'WAITING':
            status = 'NO TIMER'
        add(f'  {label:12} {status:10} next {timer.get("NextElapseUSecRealtime") or "--"}', 3 if failed else 0)
    add('  Latest runs (summary only)')
    for key, label in [('worker', 'Bug worker'), ('report', 'Morning mail')]:
        item = data[key]
        if not item:
            add(f'    {label}: no recorded run yet')
            continue
        duration = max(0, (item['finished'] or time.time()) - item['started'])
        status = item['status']
        unit = u.get('thinkpad-bug-worker.service' if key == 'worker' else 'thinkpad-morning-report.service', {})
        if status == 'running' and unit.get('ActiveState') not in ('active', 'activating'):
            status = 'interrupted / check service'
        add(f'    {label}: {status.upper()}  {time_label(item["started"])}  {duration / 60:.1f} min', 3 if status.startswith(('failed', 'interrupted')) else 0)
        if item.get('error_code'):
            add(f'      Reason: {item["error_code"]}', 3)
        if key == 'worker':
            c = item['counts']
            add(f'      Processed {sum(c.values())}  PRs {c["pr-open"]}  recovered {c["pr-recovered"]}  clarification {c["needs-clarification"]}  failed {c["failed-retryable"]}  other {c["other"]}')

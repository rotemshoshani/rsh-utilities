"""Progress galaxy: daily time-invested snapshot and its tailnet-only page."""
import datetime
import json
from pathlib import Path
import re

TITLE = 'PROGRESS GALAXY'
ORDER = 40
UNITS = ['progress-galaxy-collect.timer', 'progress-galaxy-collect.service', 'progress-galaxy-web.service']
# Written by collect.py after every run; holds only a timestamp, source names and counts.
STATUS = Path.home() / 'projects/progress-galaxy/data/status.json'
SOURCE = re.compile(r'[a-z][a-z0-9:_-]{0,30}')
STALE_HOURS = 36  # Daily timer plus random delay and catch-up slack.
URL = 'https://thinkpad.tail909cbd.ts.net:8443/'


def stamp(value):
    try:
        moment = datetime.datetime.fromisoformat(value)
        return moment if moment.tzinfo else moment.replace(tzinfo=datetime.timezone.utc)
    except (TypeError, ValueError):
        return None


def names(value):
    return sorted(v for v in value if isinstance(v, str) and SOURCE.fullmatch(v)) if isinstance(value, list) else []


def number(value):
    return value if isinstance(value, int) and not isinstance(value, bool) else 0


def collect():
    try:
        data = json.loads(STATUS.read_text())
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    return {'finished': stamp(data.get('finished')), 'ok': names(data.get('sources_ok')),
            'failed': names(data.get('sources_failed')), 'hours': number(data.get('hours_total'))}


def render(data, ctx, add):
    service = ctx['units'].get('progress-galaxy-collect.service', {})
    timer = ctx['units'].get('progress-galaxy-collect.timer', {})
    web = ctx['units'].get('progress-galaxy-web.service', {})
    now = datetime.datetime.now(datetime.timezone.utc)
    stale = not data or not data['finished'] or now - data['finished'] > datetime.timedelta(hours=STALE_HOURS)
    if service.get('ActiveState') in ('active', 'activating'):
        status, tone = 'RUNNING', 0
    elif service.get('ActiveState') == 'failed' or service.get('Result', 'success') != 'success':
        status, tone = 'FAILED', 3
    elif timer.get('ActiveState') != 'active':
        status, tone = 'NO TIMER', 2
    elif stale or data['failed']:
        status, tone = 'CHECK', 2
    else:
        status, tone = 'HEALTHY', 1
    add(f'  Collect      {status:10} next {timer.get("NextElapseUSecRealtime") or "--"}', tone)
    if data:
        when = data['finished'].astimezone().strftime('%d %b %H:%M') if data['finished'] else '--'
        total = len(data['ok']) + len(data['failed'])
        add(f'    Last run {when}    sources ok {len(data["ok"])}/{total}    {data["hours"]:,} h', 2 if stale else 0)
        if data['failed']:
            add(f'    Incomplete: {", ".join(data["failed"])}', 2)
    else:
        add('    No readable status yet', 2)
    page = web.get('ActiveState') == 'active'
    add(f'  Page         {"UP" if page else "DOWN":10} {URL}', 1 if page else 3)

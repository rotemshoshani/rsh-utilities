"""YouTube publishing: per-channel timers upload ready videos from Drive (yt-factory)."""
import datetime
import json
from pathlib import Path
import re

TITLE = 'YOUTUBE PUBLISHING'
ORDER = 30
ROOT = Path.home() / 'projects/side-hustle/yt-factory/gemini-browser'
# <channel>/<video-id>.json are upload receipts: only names and times are read.
# <channel>-status.json is the publisher's own health summary of its last real run.
RECEIPTS = ROOT / '.local/publish'
CHANNEL = re.compile(r'[a-z0-9][a-z0-9_-]{0,30}')
CODE = re.compile(r'[A-Z0-9_]{1,60}')
OUTCOMES = ('published', 'empty', 'blocked', 'failed', 'error')
STALE_HOURS = 36  # Every channel runs at least daily, plus delay and catch-up slack.


def channels():
    try:
        names = json.loads((ROOT / 'publish-channels.json').read_text())['channels']
    except (OSError, ValueError, KeyError, TypeError):
        return []
    return sorted(name for name in names if isinstance(name, str) and CHANNEL.fullmatch(name))


CHANNELS = channels()  # Read at start; restart the web page after adding a channel.
UNITS = [unit for name in CHANNELS for unit in (f'yt-publish-{name}.timer', f'yt-publish@{name}.service')]


def number(value):
    return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else None


def last_run(name):
    try:
        data = json.loads((RECEIPTS / f'{name}-status.json').read_text())
        finished = datetime.datetime.fromisoformat(data['finished_at']).astimezone().replace(tzinfo=None)
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return None
    reason = data.get('reason')
    return {'finished': finished,
            'status': data.get('status') if data.get('status') in OUTCOMES else 'unknown',
            'reason': reason if isinstance(reason, str) and CODE.fullmatch(reason) else None,
            'uploaded': number(data.get('uploaded')) or 0, 'ready_left': number(data.get('ready_left'))}


def collect():
    result = {}
    for name in CHANNELS:
        try:
            stamps = [path.stat().st_mtime for path in (RECEIPTS / name).glob('*.json')]
        except OSError:
            stamps = []
        result[name] = {'uploads': len(stamps), 'last_upload': max(stamps, default=None), 'run': last_run(name)}
    return result


def systemd_time(value):
    # systemctl prints e.g. "Sat 2026-11-07 21:05:12 IST"; the zone is local time.
    try:
        return datetime.datetime.strptime(' '.join(value.split()[1:3]), '%Y-%m-%d %H:%M:%S')
    except (AttributeError, ValueError):
        return None


def label(moment):
    return moment.strftime('%d %b %H:%M') if moment else '--'


def render(data, ctx, add):
    if not CHANNELS:
        add('  No channels readable from publish-channels.json', 2)
        return
    for name in CHANNELS:
        service = ctx['units'].get(f'yt-publish@{name}.service', {})
        timer = ctx['units'].get(f'yt-publish-{name}.timer', {})
        item = (data or {}).get(name) or {'uploads': 0, 'last_upload': None, 'run': None}
        run = item['run']
        ran = systemd_time(service.get('ExecMainExitTimestamp'))
        latest = max(filter(None, (ran, run and run['finished'])), default=None)
        if service.get('ActiveState') in ('active', 'activating'):
            status, tone = 'RUNNING', 0
        elif (service.get('ActiveState') == 'failed' or service.get('Result', 'success') != 'success'
              or (run and run['status'] in ('blocked', 'failed', 'error'))):
            status, tone = 'FAILED', 3
        elif timer.get('ActiveState') != 'active':
            status, tone = 'NO TIMER', 2
        elif not latest:
            status, tone = 'WAITING', 0
        elif run and run['ready_left'] == 0:
            status, tone = 'QUEUE EMPTY', 2
        elif datetime.datetime.now() - latest > datetime.timedelta(hours=STALE_HOURS):
            status, tone = 'CHECK', 2
        else:
            status, tone = 'HEALTHY', 1
        add(f'  {name:12} {status:11} next {timer.get("NextElapseUSecRealtime") or "--"}', tone)
        if run:
            left = '?' if run['ready_left'] is None else run['ready_left']
            add(f'    Last run {label(run["finished"])} {run["status"].upper()}  uploaded {run["uploaded"]}    ready left {left}',
                3 if status == 'FAILED' else (2 if run['ready_left'] == 0 else 0))
            if run['reason']:
                add(f'    Reason: {run["reason"]}', 3)
        elif ran:
            add(f'    Last run {label(ran)} exit {service.get("ExecMainStatus", "?")} (no status file)', 3 if status == 'FAILED' else 0)
        else:
            add('    Last run: never ran')
        last = datetime.datetime.fromtimestamp(item['last_upload']) if item['last_upload'] else None
        add(f'    Uploads on this machine {item["uploads"]}, latest {label(last)}')

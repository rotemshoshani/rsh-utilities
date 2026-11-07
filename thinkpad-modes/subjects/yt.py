"""YouTube publishing: per-channel timers upload ready videos from Drive (yt-factory)."""
import datetime
import json
from pathlib import Path
import re

TITLE = 'YOUTUBE PUBLISHING'
ORDER = 30
ROOT = Path.home() / 'projects/side-hustle/yt-factory/gemini-browser'
# Upload receipts, one <video-id>.json per upload that reached YouTube. Only names
# and modification times are read, never contents.
RECEIPTS = ROOT / '.local/publish'
CHANNEL = re.compile(r'[a-z0-9][a-z0-9_-]{0,30}')
STALE_HOURS = 36  # Every channel runs at least daily, plus delay and catch-up slack.


def channels():
    try:
        names = json.loads((ROOT / 'publish-channels.json').read_text())['channels']
    except (OSError, ValueError, KeyError, TypeError):
        return []
    return sorted(name for name in names if isinstance(name, str) and CHANNEL.fullmatch(name))


CHANNELS = channels()  # Read at start; restart the web page after adding a channel.
UNITS = [unit for name in CHANNELS for unit in (f'yt-publish-{name}.timer', f'yt-publish@{name}.service')]


def collect():
    result = {}
    for name in CHANNELS:
        try:
            stamps = [path.stat().st_mtime for path in (RECEIPTS / name).glob('*.json')]
        except OSError:
            stamps = []
        result[name] = {'uploads': len(stamps), 'last_upload': max(stamps, default=None)}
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
        ran = systemd_time(service.get('ExecMainExitTimestamp'))
        if service.get('ActiveState') in ('active', 'activating'):
            status, tone = 'RUNNING', 0
        elif service.get('ActiveState') == 'failed' or service.get('Result', 'success') != 'success':
            status, tone = 'FAILED', 3
        elif timer.get('ActiveState') != 'active':
            status, tone = 'NO TIMER', 2
        elif not ran:
            status, tone = 'WAITING', 0
        elif datetime.datetime.now() - ran > datetime.timedelta(hours=STALE_HOURS):
            status, tone = 'CHECK', 2
        else:
            status, tone = 'HEALTHY', 1
        add(f'  {name:12} {status:10} next {timer.get("NextElapseUSecRealtime") or "--"}', tone)
        outcome = 'never ran' if not ran else ('OK' if status != 'FAILED' else f'exit {service.get("ExecMainStatus", "?")}')
        item = (data or {}).get(name) or {'uploads': 0, 'last_upload': None}
        last = datetime.datetime.fromtimestamp(item['last_upload']) if item['last_upload'] else None
        add(f'    Last run {label(ran)} {outcome}    uploads {item["uploads"]}, latest {label(last)}',
            3 if status == 'FAILED' else 0)
    if any(ctx['units'].get(f'yt-publish@{n}.service', {}).get('Result', 'success') != 'success' for n in CHANNELS):
        add('    A failure can be blocked, uncertain upload or YouTube login; see the guide', 3)

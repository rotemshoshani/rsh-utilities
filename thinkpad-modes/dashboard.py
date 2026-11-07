#!/usr/bin/env python3
"""Live local operational metadata. No provider calls, logs or report content."""
import argparse
import curses
import datetime
import importlib.util
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys

HOME = Path.home()
STATE = HOME / '.local/state/thinkpad-modes'
PROPERTIES = ['Id', 'ActiveState', 'SubState', 'Result', 'NRestarts',
              'NextElapseUSecRealtime', 'ExecMainStatus', 'ExecMainExitTimestamp']
# Each subjects/*.py file is one dashboard section with its own health logic.
# See README "Adding a service".
SUBJECT_DIR = Path(__file__).resolve().with_name('subjects')
# Units no subject claims still appear under OTHER UNITS: every thinkpad-* unit,
# plus names listed one per line in this file.
EXTRA_UNITS = HOME / '.config/thinkpad-modes/monitored-units'
UNIT_NAME = re.compile(r'[A-Za-z0-9][A-Za-z0-9@._:-]*\.(service|timer|target|socket|path)')


def load_subjects():
    subjects = {}
    for path in sorted(SUBJECT_DIR.glob('[!_]*.py')):
        try:
            spec = importlib.util.spec_from_file_location(f'subject_{path.stem}', path)
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            module.TITLE, module.UNITS, module.collect, module.render
        except Exception:
            module = None  # A broken subject must not take the whole dashboard down.
        subjects[path.stem] = module
    return dict(sorted(subjects.items(), key=lambda item: (getattr(item[1], 'ORDER', 99), item[0])))


SUBJECTS = load_subjects()
WEB_UNIT = 'thinkpad-web-status.service'  # This dashboard's own web page; shown in the header.
UNITS = [WEB_UNIT, *(unit for module in SUBJECTS.values() if module for unit in module.UNITS)]


def properties(text, wanted=UNITS):
    result = {}
    for block in text.strip().split('\n\n'):
        item = dict(line.split('=', 1) for line in block.splitlines() if '=' in line)
        if item.get('Id') in wanted:
            result[item['Id']] = {k: v for k, v in item.items() if k in PROPERTIES}
    return result


def extra_units():
    try:
        lines = EXTRA_UNITS.read_text().splitlines()
    except OSError:
        return []
    names = [line.split('#', 1)[0].strip() for line in lines]
    return [name for name in names if UNIT_NAME.fullmatch(name)]


def monitored():
    names = []
    try:
        result = subprocess.run(['systemctl', '--user', 'list-unit-files', '--no-legend',
                                 '--plain', '--', 'thinkpad-*'],
                                capture_output=True, text=True, timeout=3)
        names = [line.split()[0] for line in result.stdout.splitlines() if line.split()]
    except (OSError, subprocess.TimeoutExpired):
        pass
    # Templates (foo@.service) cannot be queried and would fail the whole show call.
    found = [name for name in [*UNITS, *names, *extra_units()]
             if UNIT_NAME.fullmatch(name) and '@.' not in name]
    return list(dict.fromkeys(found))


def units(names=None):
    names = names or UNITS
    try:
        result = subprocess.run(['systemctl', '--user', 'show',
                                 '--property=' + ','.join(PROPERTIES), '--', *names],
                                capture_output=True, text=True, timeout=3)
        return properties(result.stdout, names) if result.returncode == 0 else {}
    except (OSError, subprocess.TimeoutExpired):
        return {}


def laptop():
    info = {}
    try:
        memory = {}
        for line in Path('/proc/meminfo').read_text().splitlines():
            key, value = line.split(':', 1)
            if key in ('MemTotal', 'MemAvailable', 'SwapTotal', 'SwapFree'):
                memory[key] = int(value.split()[0]) / 1024**2
        info['ram'] = (memory['MemTotal'] - memory['MemAvailable'], memory['MemTotal'])
        info['swap'] = (memory['SwapTotal'] - memory['SwapFree'], memory['SwapTotal'])
        info['uptime'] = float(Path('/proc/uptime').read_text().split()[0])
    except (OSError, ValueError, KeyError):
        pass
    info['load'] = os.getloadavg()[0]
    info['cores'] = os.cpu_count() or 1
    disk = shutil.disk_usage(HOME)
    info['disk'] = (disk.used / 1024**3, disk.total / 1024**3)
    temps = []
    for path in Path('/sys/class/thermal').glob('thermal_zone*/temp'):
        try:
            temp = int(path.read_text()) / 1000
            if 0 < temp < 150:
                temps.append(temp)
        except (OSError, ValueError):
            pass
    info['temperature'] = max(temps) if temps else None
    info['batteries'] = []
    for path in Path('/sys/class/power_supply').glob('BAT*'):
        try:
            capacity = int((path / 'capacity').read_text())
            status = (path / 'status').read_text().strip()
            status = status if status in ('Charging', 'Discharging', 'Full', 'Not charging', 'Unknown') else 'Unknown'
            info['batteries'].append((path.name, capacity, status))
        except (OSError, ValueError):
            pass
    info['ac'] = None
    for path in Path('/sys/class/power_supply').glob('*/online'):
        try:
            if (path.parent / 'type').read_text().strip() == 'Mains':
                info['ac'] = path.read_text().strip() == '1'
        except OSError:
            pass
    return info


def collect():
    names = monitored()
    subjects = {}
    for key, module in SUBJECTS.items():
        try:
            subjects[key] = module.collect()
        except Exception:
            pass  # Rendered as unavailable rather than failing every section.
    return {'server': (STATE / 'server-enabled').exists(),
            'armed': (STATE / 'schedules-armed').exists(),
            'monitored': names, 'units': units(names), 'laptop': laptop(), 'subjects': subjects}


def unit_line(name, item):
    state = f"{item.get('ActiveState', 'unknown')}/{item.get('SubState', '?')}"
    text = f'  {name:40} {state:20}'
    if item.get('Result', 'success') != 'success':
        text += f" result {item['Result']}"
    if name.endswith('.timer'):
        text += f" next {item.get('NextElapseUSecRealtime') or '--'}"
    elif int(item.get('NRestarts') or 0):
        text += f" restarts {item['NRestarts']}"
    failed = item.get('ActiveState') == 'failed' or item.get('Result', 'success') != 'success'
    return text, 3 if failed else 0


def render(data, controls=True):
    lines = []
    def add(text='', tone=0):
        lines.append((text, tone))
    add('THINKPAD  /  SERVER HEALTH', 4)
    add(datetime.datetime.now().strftime('%a %d %b %Y  %H:%M:%S %Z') + ('   |   refresh 5s' if controls else ''))
    u = data['units']
    web = u.get(WEB_UNIT, {}).get('ActiveState', 'unknown')
    add('Mode: ' + ('SERVER' if data['server'] else 'LAPTOP') + '    Schedules: ' + ('ARMED' if data['armed'] else 'HELD')
        + f'    Web page: {web}', 0 if web == 'active' else 2)
    add()
    if not u:
        add('Systemd status unavailable', 3)
    ctx = {'server': data['server'], 'armed': data['armed'], 'units': u}
    for key, module in SUBJECTS.items():
        add(getattr(module, 'TITLE', key.upper()), 4)
        try:
            if key not in data['subjects']:
                raise LookupError
            module.render(data['subjects'][key], ctx, add)
        except Exception:
            add(f'  Status unavailable: subjects/{key}.py failed', 3)
        add()
    add('LAPTOP', 4)
    hw = data['laptop']
    add(f'  Load {hw["load"]:.2f} / {hw["cores"]} CPUs    Uptime {hw.get("uptime", 0) / 3600:.1f}h', 2 if hw['load'] > hw['cores'] else 0)
    for key, label in [('ram', 'RAM'), ('swap', 'Swap'), ('disk', 'Disk')]:
        if key in hw:
            used, total = hw[key]
            add(f'  {label:5} {used:.1f} / {total:.1f} GiB', 2 if total and used / total > .9 else 0)
    if hw['temperature'] is not None:
        add(f'  Temperature {hw["temperature"]:.0f} C', 2 if hw['temperature'] >= 85 else 0)
    add('  Power: ' + ('AC connected' if hw['ac'] else 'BATTERY' if hw['ac'] is False else 'unknown'), 2 if hw['ac'] is False else 0)
    for name, capacity, status in hw['batteries']:
        add(f'  {name}: {capacity}%  {status}', 2 if capacity < 20 else 0)
    other = [name for name in data['monitored'] if name not in UNITS]
    if other:
        add()
        add('OTHER UNITS  /  no subject section yet', 4)
        for name in other:
            add(*unit_line(name, u.get(name, {'ActiveState': 'not-found'})))
    if controls:
        add()
        add('q close view  |  r refresh  |  arrows scroll  |  tmux: Ctrl+b, d detach')
        add('Closing this view does not stop services. Laptop Mode.sh stops them safely.')
    return lines


def screen(stdscr):
    curses.curs_set(0)
    if curses.has_colors():
        curses.start_color()
        curses.use_default_colors()
        for i, color in enumerate((curses.COLOR_GREEN, curses.COLOR_YELLOW, curses.COLOR_RED, curses.COLOR_CYAN), 1):
            curses.init_pair(i, color, -1)
    stdscr.timeout(5000)
    offset = 0
    while True:
        lines = render(collect())
        stdscr.erase()
        height, width = stdscr.getmaxyx()
        offset = min(offset, max(0, len(lines) - height))
        for y, (text, tone) in enumerate(lines[offset:offset + height]):
            try:
                stdscr.addnstr(y, 0, text, max(0, width - 1), curses.color_pair(tone) if curses.has_colors() else 0)
            except curses.error:
                pass
        stdscr.refresh()
        key = stdscr.getch()
        if key in (ord('q'), 27):
            return
        if key == curses.KEY_DOWN:
            offset += 1
        elif key == curses.KEY_UP:
            offset = max(0, offset - 1)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--once', action='store_true')
    parser.add_argument('--tmux', action='store_true')
    args = parser.parse_args()
    if args.once or not sys.stdout.isatty():
        print('\n'.join(text for text, _ in render(collect())))
    elif args.tmux and not os.environ.get('TMUX') and shutil.which('tmux'):
        command = shlex.join([sys.executable, str(Path(__file__).resolve())])
        os.execvp('tmux', ['tmux', 'new-session', '-A', '-s', 'thinkpad-status', command])
    else:
        curses.wrapper(screen)


if __name__ == '__main__':
    main()

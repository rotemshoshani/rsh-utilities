import importlib.util
from contextlib import closing
import datetime
import json
from pathlib import Path
import sqlite3
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch


def load(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


d = load('dashboard')
m = load('modes')
w = load('web')
meniv = d.SUBJECTS['meniv']
spend = d.SUBJECTS['spend']
yt = d.SUBJECTS['yt']
galaxy = d.SUBJECTS['galaxy']
LAPTOP = {'load': 0, 'cores': 4, 'temperature': None, 'ac': True, 'batteries': []}


def snapshot(units=None, monitored=(), **subjects):
    base = {'meniv': {'archive': None, 'worker': None, 'report': None}, 'spend': None, 'yt': None, 'galaxy': None}
    return {'server': True, 'armed': True, 'units': units or {}, 'monitored': list(monitored),
            'laptop': LAPTOP, 'subjects': {**base, **subjects}}


def text(data):
    return '\n'.join(t for t, _ in d.render(data))


class DashboardTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def test_worker_output_keeps_only_counts(self):
        output = json.dumps({'command': 'run', 'queueEmpty': False,
                             'results': ['pr-open', 'failed-retryable', 'unknown-value'],
                             'failures': ['PRIVATE-SENTINEL'], 'reconciliation': {'private': 'PRIVATE-SENTINEL'}})
        counts, empty = m.summarize_output(output)
        self.assertEqual(counts['pr-open'], 1)
        self.assertEqual(counts['failed-retryable'], 1)
        self.assertEqual(counts['other'], 1)
        self.assertFalse(empty)
        self.assertNotIn('PRIVATE', json.dumps(counts))
        self.assertNotIn('unknown-value', json.dumps(counts))

    def test_invalid_worker_output_is_not_success(self):
        with self.assertRaises(RuntimeError):
            m.summarize_output('not a structured worker result')

    def test_history_bounded_and_private(self):
        with patch.object(m, 'STATE', self.root):
            for i in range(25):
                m.save_record('worker', {'status': 'success', 'started': i}, finished=True)
        history = self.root / 'worker-history.json'
        self.assertEqual(len(json.loads(history.read_text())), 20)
        self.assertEqual(history.stat().st_mode & 0o777, 0o600)

    def test_failure_writes_end_status(self):
        for name in ('server-enabled', 'schedules-armed'):
            (self.root / name).touch()
        with patch.object(m, 'STATE', self.root), patch.object(m, 'in_window', return_value=True), patch.object(m, 'execute_job', side_effect=RuntimeError('PRIVATE-SENTINEL')):
            with self.assertRaises(RuntimeError):
                m.job('worker')
        text = (self.root / 'worker-latest.json').read_text()
        self.assertNotIn('PRIVATE', text)
        data = json.loads(text)
        self.assertEqual(data['status'], 'failed')
        self.assertIn('finished', data)

    def test_archive_reads_health_only(self):
        path = self.root / '.local/state/meniv-bug-worker/error-archive/errors.sqlite'
        path.parent.mkdir(parents=True)
        with closing(sqlite3.connect(path)) as db:
            db.execute('CREATE TABLE health (deployment TEXT,lastPageAt REAL,running INTEGER,reconnects INTEGER)')
            db.execute('INSERT INTO health VALUES (?,?,?,?)', ('tremendous-avocet-15', time.time() * 1000, 1, 2))
            db.commit()
        with patch.object(meniv, 'HOME', self.root):
            health = meniv.archive_health()
        self.assertTrue(health['running'])
        self.assertLess(health['age'], 5)
        self.assertEqual(health['reconnects'], 2)

    @unittest.skipUnless(hasattr(m, 'ReportError'), 'needs the ThinkPad mail error-code fix (c00e268)')
    def test_report_failure_records_only_allowlisted_code(self):
        for name in ('server-enabled', 'schedules-armed'):
            (self.root / name).touch()
        error = m.ReportError('PRIVATE-SENTINEL\nGMAIL_CREDENTIAL_JSON_INVALID\n')
        with patch.object(m, 'STATE', self.root), patch.object(m, 'execute_job', side_effect=error):
            with self.assertRaisesRegex(RuntimeError, '^GMAIL_CREDENTIAL_JSON_INVALID$'):
                m.job('report')
        text = (self.root / 'report-latest.json').read_text()
        self.assertNotIn('PRIVATE', text)
        self.assertEqual(json.loads(text)['error_code'], 'GMAIL_CREDENTIAL_JSON_INVALID')
        with patch.object(meniv, 'STATE', self.root):
            self.assertEqual(meniv.record('report')['error_code'], 'GMAIL_CREDENTIAL_JSON_INVALID')

    @unittest.skipUnless(hasattr(m, 'ReportError'), 'needs the ThinkPad mail error-code fix (c00e268)')
    def test_unknown_error_is_never_exposed(self):
        self.assertEqual(str(m.ReportError('PRIVATE-SENTINEL')), 'REPORT_FAILED')
        (self.root / 'report-latest.json').write_text(json.dumps({'status': 'failed', 'error_code': 'PRIVATE-SENTINEL'}))
        with patch.object(meniv, 'STATE', self.root):
            self.assertIsNone(meniv.record('report')['error_code'])

    def test_systemd_parser_excludes_other_properties(self):
        text = 'Id=thinkpad-bug-worker.service\nActiveState=failed\nEnvironment=PRIVATE-SENTINEL\n'
        parsed = d.properties(text)
        self.assertEqual(parsed['thinkpad-bug-worker.service']['ActiveState'], 'failed')
        self.assertNotIn('PRIVATE', json.dumps(parsed))

    def test_stale_collector_not_healthy(self):
        data = snapshot({'thinkpad-error-collector.service': {'ActiveState': 'active'}},
                        meniv={'archive': {'running': True, 'age': 120, 'reconnects': 1}, 'worker': None, 'report': None})
        out = text(data).split('SPEND TRACKER')[0]
        self.assertIn('CHECK', out)
        self.assertNotIn('HEALTHY', out)
        self.assertIn('no recorded run yet', out)

    def test_spend_status_allowlisted_and_health(self):
        path = self.root / 'sync-status.json'
        recent = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(hours=2)).isoformat()
        path.write_text(json.dumps({'cal': {'last_success': {'finished_at': recent, 'received': 5, 'inserted': 1,
                                                             'updated': 0, 'removed': 0, 'merchant': 'PRIVATE-SENTINEL'},
                                            'last_run': {'finished_at': recent, 'ok': 1, 'error_type': None},
                                            'failures_since_success': 0},
                                    'rows': {'total': 42}, 'months': ['PRIVATE-SENTINEL']}))
        with patch.object(spend, 'STATUS', path):
            data = spend.collect()
        self.assertNotIn('PRIVATE', repr(data))
        units = {'spend-cal-pull.timer': {'ActiveState': 'active', 'NextElapseUSecRealtime': 'tomorrow'},
                 'spend-cal-pull.service': {'ActiveState': 'inactive', 'Result': 'success'}}
        out = text(snapshot(units, spend=data)).split('SPEND TRACKER')[1]
        self.assertIn('HEALTHY', out)
        self.assertIn('rows 42', out)
        data['failures'], data['ok'], data['error'] = 2, False, 'auth'
        self.assertIn('CHECK', text(snapshot(units, spend=data)).split('SPEND TRACKER')[1])
        units['spend-cal-pull.service']['Result'] = 'exit-code'
        self.assertIn('FAILED', text(snapshot(units, spend=data)).split('SPEND TRACKER')[1])

    def test_galaxy_status_allowlisted_and_health(self):
        path = self.root / 'status.json'
        recent = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(hours=3)).isoformat()
        path.write_text(json.dumps({'finished': recent, 'sources_ok': ['garmin', 'git:meniv', 'PRIVATE-SENTINEL'],
                                    'sources_failed': [], 'hours_total': 2871, 'fields': 8,
                                    'titles': ['PRIVATE-SENTINEL']}))
        with patch.object(galaxy, 'STATUS', path):
            data = galaxy.collect()
        self.assertNotIn('PRIVATE', repr(data))
        units = {'progress-galaxy-collect.timer': {'ActiveState': 'active', 'NextElapseUSecRealtime': 'tomorrow'},
                 'progress-galaxy-collect.service': {'ActiveState': 'inactive', 'Result': 'success'},
                 'progress-galaxy-web.service': {'ActiveState': 'active'}}
        out = text(snapshot(units, galaxy=data)).split('PROGRESS GALAXY')[1]
        self.assertIn('HEALTHY', out)
        self.assertIn('sources ok 2/2', out)
        self.assertIn('UP', out)
        data['failed'] = ['gcal']
        out = text(snapshot(units, galaxy=data)).split('PROGRESS GALAXY')[1]
        self.assertIn('CHECK', out)
        self.assertIn('Incomplete: gcal', out)
        units['progress-galaxy-collect.service']['Result'] = 'exit-code'
        units['progress-galaxy-web.service']['ActiveState'] = 'failed'
        out = text(snapshot(units, galaxy=data)).split('PROGRESS GALAXY')[1]
        self.assertIn('FAILED', out)
        self.assertIn('DOWN', out)
        with patch.object(galaxy, 'STATUS', self.root / 'missing.json'):
            self.assertIsNone(galaxy.collect())
        self.assertIn('No readable status yet', text(snapshot(units)))

    def test_spend_rejects_unsafe_error_text(self):
        path = self.root / 'sync-status.json'
        path.write_text(json.dumps({'cal': {'last_run': {'ok': 0, 'error_type': 'PRIVATE SENTINEL with spaces'}}}))
        with patch.object(spend, 'STATUS', path):
            self.assertIsNone(spend.collect()['error'])
        with patch.object(spend, 'STATUS', self.root / 'missing.json'):
            self.assertIsNone(spend.collect())
        self.assertIn('No readable sync status', text(snapshot()))

    def test_yt_channels_receipts_and_health(self):
        root = self.root / 'gb'
        (root / '.local/publish/rio').mkdir(parents=True)
        (root / 'publish-channels.json').write_text(json.dumps({'channels': {'rio': {}, 'Bad Name': {}}}))
        receipt = root / '.local/publish/rio/abc.json'
        receipt.write_text('PRIVATE-SENTINEL')
        with patch.object(yt, 'ROOT', root), patch.object(yt, 'RECEIPTS', root / '.local/publish'):
            self.assertEqual(yt.channels(), ['rio'])
            with patch.object(yt, 'CHANNELS', ['rio']):
                data = yt.collect()
                self.assertEqual(data['rio']['uploads'], 1)
                self.assertNotIn('PRIVATE', repr(data))
                recent = (datetime.datetime.now() - datetime.timedelta(hours=1)).strftime('Sat %Y-%m-%d %H:%M:%S IST')
                units = {'yt-publish-rio.timer': {'ActiveState': 'active', 'NextElapseUSecRealtime': 'tomorrow'},
                         'yt-publish@rio.service': {'ActiveState': 'inactive', 'Result': 'success'}}
                section = lambda: text(snapshot(units, yt=data)).split('YOUTUBE PUBLISHING')[1]
                self.assertIn('WAITING', section())
                self.assertIn('never ran', section())
                units['yt-publish@rio.service']['ExecMainExitTimestamp'] = recent
                self.assertIn('HEALTHY', section())
                units['yt-publish@rio.service'].update(Result='exit-code', ExecMainStatus='1')
                self.assertIn('FAILED', section())
                self.assertIn('exit 1', section())
                old = (datetime.datetime.now() - datetime.timedelta(hours=40)).strftime('Sat %Y-%m-%d %H:%M:%S IST')
                units['yt-publish@rio.service'].update(Result='success', ExecMainExitTimestamp=old)
                self.assertIn('CHECK', section())
                status = root / '.local/publish/rio-status.json'
                fresh = datetime.datetime.now(datetime.timezone.utc).isoformat()
                status.write_text(json.dumps({'finished_at': fresh, 'status': 'published', 'reason': None,
                                              'uploaded': 1, 'ready_left': 4, 'title': 'PRIVATE-SENTINEL'}))
                data = yt.collect()
                self.assertNotIn('PRIVATE', repr(data))
                self.assertIn('HEALTHY', section())
                self.assertIn('ready left 4', section())
                status.write_text(json.dumps({'finished_at': fresh, 'status': 'empty', 'reason': None, 'uploaded': 0, 'ready_left': 0}))
                data = yt.collect()
                self.assertIn('QUEUE EMPTY', section())
                status.write_text(json.dumps({'finished_at': fresh, 'status': 'error', 'reason': 'PUBLISH_YOUTUBE_AUTH_REQUIRED',
                                              'uploaded': 0, 'ready_left': None}))
                data = yt.collect()
                self.assertIn('FAILED', section())
                self.assertIn('Reason: PUBLISH_YOUTUBE_AUTH_REQUIRED', section())
                status.write_text(json.dumps({'finished_at': fresh, 'status': 'failed', 'reason': 'private text here'}))
                data = yt.collect()
                self.assertNotIn('private text', section())

    def test_broken_subject_isolated(self):
        broken = SimpleNamespace(TITLE='BROKEN', UNITS=[], collect=lambda: 1 / 0,
                                 render=lambda *a: 1 / 0)
        with patch.dict(d.SUBJECTS, {'broken': broken}):
            out = text(snapshot())
        self.assertIn('subjects/broken.py failed', out)
        self.assertIn('MENIV CRM', out)
        self.assertIn('LAPTOP', out)

    def test_extra_units_file_validates_names(self):
        path = self.root / 'monitored-units'
        path.write_text('# comment\nspend-cal-pull.timer\nspend-cal-pull.service  # job\n--evil.service\nbad name.service\nnotaunit\n')
        with patch.object(d, 'EXTRA_UNITS', path):
            self.assertEqual(d.extra_units(), ['spend-cal-pull.timer', 'spend-cal-pull.service'])
        with patch.object(d, 'EXTRA_UNITS', self.root / 'missing'):
            self.assertEqual(d.extra_units(), [])

    def test_unclaimed_units_listed_generically(self):
        data = snapshot({'new-thing.service': {'ActiveState': 'failed', 'SubState': 'failed', 'Result': 'exit-code'},
                         'new-thing.timer': {'ActiveState': 'active', 'SubState': 'waiting', 'NextElapseUSecRealtime': 'Sat 2026-11-08 06:30'}},
                        ['thinkpad-bug-worker.timer', 'new-thing.service', 'new-thing.timer'])
        lines = d.render(data, controls=False)
        other = '\n'.join(t for t, _ in lines).split('OTHER UNITS')[1]
        self.assertNotIn('thinkpad-bug-worker.timer', other)
        self.assertIn('Web page: unknown', lines[2][0])
        data['monitored'].append('thinkpad-web-status.service')
        self.assertNotIn('thinkpad-web-status', text(data).split('OTHER UNITS')[1])
        failed = [tone for text, tone in lines if 'new-thing.service' in text]
        self.assertEqual(failed, [3])
        self.assertTrue(any('new-thing.timer' in t and '06:30' in t for t, _ in lines))
        self.assertFalse(any('Ctrl+b' in t for t, _ in lines))

    def test_web_page_escapes_and_has_no_controls(self):
        page = w.page(snapshot(monitored=['x<script>.service'])).decode()
        self.assertNotIn('<script>', page)
        self.assertNotIn('<form', page)
        self.assertIn('&lt;script&gt;', page)

    def test_web_serves_only_fixed_icons(self):
        self.assertIn('apple-touch-icon', w.page(snapshot()).decode())
        self.assertIn("img-src 'self'", w.HEADERS['Content-Security-Policy'])
        for path, name in w.ICONS.items():
            self.assertTrue((w.ICON_DIR / name).read_bytes().startswith(b'\x89PNG'), path)
        self.assertNotIn('/icons/../web.py', w.ICONS)

    def test_web_host_check(self):
        self.assertTrue(w.allowed_host('thinkpad.tail909cbd.ts.net', 8787))
        self.assertTrue(w.allowed_host('127.0.0.1:8787', 8787))
        self.assertFalse(w.allowed_host('evil.example', 8787))
        self.assertFalse(w.allowed_host('127.0.0.1:1', 8787))
        self.assertFalse(w.allowed_host(None, 8787))


if __name__ == '__main__':
    unittest.main()

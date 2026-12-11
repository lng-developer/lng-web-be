import importlib.util
import sys
import types
import unittest
from datetime import datetime
from pathlib import Path

sys.modules['zk'] = types.SimpleNamespace(ZK=None)
spec = importlib.util.spec_from_file_location('attendance_worker', Path(__file__).with_name('worker.py'))
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


class WorkerTest(unittest.TestCase):
    def test_range_deduplication_and_timezone(self):
        def event(code, timestamp):
            return types.SimpleNamespace(user_id=code, timestamp=datetime.fromisoformat(timestamp))
        morning = event('2508', '2026-12-09T07:58:37')
        items = worker.make_punches([morning, morning, event('2508', '2026-12-08T07:00:00')], '2026-12-09', '2026-12-09')
        self.assertEqual(items, [{'employeeCode': 'J2508', 'occurredAt': '2026-12-09T00:58:37.000Z'}])

    def test_past_date_before_previous_start_is_supported(self):
        event = types.SimpleNamespace(user_id='2508', timestamp=datetime.fromisoformat('2026-11-01T08:00:00'))
        self.assertEqual(worker.make_punches([event], '2026-11-01', '2026-11-02')[0]['occurredAt'], '2026-11-01T01:00:00.000Z')

    def test_rejects_invalid_employee_code_inside_range(self):
        with self.assertRaises(ValueError):
            worker.make_punches([types.SimpleNamespace(user_id='bad', timestamp=datetime(2026, 12, 9))], '2026-12-09', '2026-12-09')


if __name__ == '__main__':
    unittest.main()

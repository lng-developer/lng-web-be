import importlib.util
import sys
import types
import unittest
from datetime import datetime, timezone
from pathlib import Path

sys.modules['zk'] = types.SimpleNamespace(ZK=None)
spec = importlib.util.spec_from_file_location('attendance_worker', Path(__file__).with_name('worker.py'))
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


class WorkerTest(unittest.TestCase):
    def test_vietnam_due_time_and_missed_run(self):
        self.assertEqual(str(worker.scheduled_day(datetime(2026, 12, 9, 14, 59, tzinfo=timezone.utc))), '2026-12-08')
        self.assertEqual(str(worker.scheduled_day(datetime(2026, 12, 9, 15, 0, tzinfo=timezone.utc))), '2026-12-09')
        self.assertEqual(str(worker.scheduled_day(datetime(2026, 12, 10, 1, 0, tzinfo=timezone.utc))), '2026-12-09')

    def test_deduplication_timezone_and_start_date(self):
        def event(code, timestamp):
            return types.SimpleNamespace(user_id=code, timestamp=datetime.fromisoformat(timestamp))
        morning = event('2508', '2026-12-09T07:58:37')
        items = worker.make_punches([morning, morning, event('2508', '2026-12-08T07:00:00')])
        self.assertEqual(items, [{'employeeCode': 'J2508', 'occurredAt': '2026-12-09T00:58:37.000Z'}])

    def test_rejects_non_numeric_device_id(self):
        with self.assertRaises(ValueError):
            worker.make_punches([types.SimpleNamespace(user_id='bad', timestamp=datetime.now())])


if __name__ == '__main__':
    unittest.main()

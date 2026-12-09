"""Read attendance events; Task Scheduler invokes this at 22:00 and on retry."""
import json
import msvcrt
import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

from zk import ZK

ROOT = Path(__file__).resolve().parent
VIETNAM = timezone(timedelta(hours=7))
START = '2026-12-09'


def scheduled_day(now):
    local = now.astimezone(VIETNAM)
    return local.date() if local.hour >= 22 else local.date() - timedelta(days=1)


def make_punches(records):
    punches = set()
    for record in records:
        employee = str(record.user_id)
        stamp = record.timestamp
        if not employee.isascii() or not employee.isdigit() or len(employee) > 16 or not isinstance(stamp, datetime):
            raise ValueError('Invalid device event')
        if stamp.date().isoformat() < START:
            continue
        if stamp.tzinfo is not None:
            raise ValueError('Unexpected device timezone')
        utc = stamp.replace(tzinfo=VIETNAM).astimezone(timezone.utc)
        punches.add((f'J{employee}', utc.strftime('%Y-%m-%dT%H:%M:%S.000Z')))
    return [{'employeeCode': employee, 'occurredAt': stamp} for employee, stamp in sorted(punches, key=lambda p: (p[1], p[0]))]


def run():
    config = json.loads((ROOT / 'config.json').read_text(encoding='utf-8'))
    base = config['api_url'].rstrip('/')
    if urlsplit(base).scheme != 'https' or len(config['token']) < 32:
        raise ValueError('HTTPS and a token of at least 32 characters are required')
    due = scheduled_day(datetime.now(VIETNAM)).isoformat()
    state = ROOT / 'state.json'
    if due < START:
        return
    if state.exists() and json.loads(state.read_text(encoding='utf-8')).get('last_success', '') >= due:
        return
    connection = None
    try:
        connection = ZK(config['device_ip'], port=int(config.get('device_port', 4370)), timeout=20,
                        password=int(config.get('device_password', 0))).connect()
        punches = make_punches(connection.get_attendance())
    finally:
        if connection:
            connection.disconnect()
    if not punches:
        raise ValueError('No attendance events found since start date')
    for offset in range(0, len(punches), 100):
        body = json.dumps({'punches': punches[offset:offset + 100]}).encode('utf-8')
        request = Request(base + '/api/hr/integrations/sql-attendance/device-punches', data=body,
                          headers={'Content-Type': 'application/json', 'X-Device-Token': config['token']})
        with urlopen(request, timeout=90) as response:
            result = json.load(response)
            if not result.get('success') or result.get('data', {}).get('failed'):
                raise RuntimeError('Backend did not accept all events')
    temporary = ROOT / 'state.tmp'
    temporary.write_text(json.dumps({'last_success': due}), encoding='utf-8')
    os.replace(temporary, state)
    print(f'Synced {len(punches)} attendance events for scheduled day {due}')


if __name__ == '__main__':
    with open(ROOT / 'worker.lock', 'a+b') as lock:
        try:
            lock.seek(0)
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            run()
        except Exception as error:
            print(f'Attendance sync failed: {error}', file=sys.stderr)
            sys.exit(1)

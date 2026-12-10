"""Poll LNG Web for scheduled/manual device attendance runs."""
import json
import msvcrt
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import Request, urlopen
from urllib.error import HTTPError

from zk import ZK

ROOT = Path(__file__).resolve().parent
VIETNAM = timezone(timedelta(hours=7))
CONTROL = '/api/hr/integrations/sql-attendance/device-control'


def make_punches(records, from_date, to_date):
    punches = set()
    for record in records:
        employee = str(record.user_id)
        stamp = record.timestamp
        if not isinstance(stamp, datetime):
            raise ValueError('Invalid device event')
        if not from_date <= stamp.date().isoformat() <= to_date:
            continue
        if not employee.isascii() or not employee.isdigit() or len(employee) > 16:
            raise ValueError('Invalid device event')
        if stamp.tzinfo is not None:
            raise ValueError('Unexpected device timezone')
        utc = stamp.replace(tzinfo=VIETNAM).astimezone(timezone.utc)
        punches.add((f'J{employee}', utc.strftime('%Y-%m-%dT%H:%M:%S.000Z')))
    return [{'employeeCode': employee, 'occurredAt': stamp} for employee, stamp in sorted(punches, key=lambda p: (p[1], p[0]))]


def run():
    config = json.loads((ROOT / 'config.json').read_text(encoding='utf-8-sig'))
    base = config['api_url'].rstrip('/')
    if urlsplit(base).scheme != 'https' or len(config['token']) < 32:
        raise ValueError('HTTPS and a token of at least 32 characters are required')

    def post(path, payload):
        body = json.dumps(payload).encode('utf-8')
        req = Request(base + path, data=body, headers={'Content-Type': 'application/json', 'X-Device-Token': config['token']})
        with urlopen(req, timeout=90) as response:
            result = json.load(response)
            if not result.get('success'):
                raise RuntimeError('Backend rejected request')
            return result['data']

    job = post(CONTROL + '/poll', {}).get('job')
    if not job:
        return
    lease = {'id': job['id'], 'leaseToken': job['leaseToken']}
    count = 0
    summary = {'inserted': 0, 'updated': 0, 'unchanged': 0, 'failed': 0}
    failures = {}
    def remember_failures(items):
        for item in items:
            key = (item['employeeCode'], item['reason'])
            if len(failures) < 100:
                failures[key] = item

    stage = 'DEVICE_READ_FAILED'
    try:
        post(CONTROL + '/renew', lease)
        connection = None
        try:
            connection = ZK(config['device_ip'], port=int(config.get('device_port', 4370)), timeout=20,
                            password=int(config.get('device_password', 0))).connect()
            punches = make_punches(connection.get_attendance(), job['fromDate'], job['toDate'])
        finally:
            if connection:
                connection.disconnect()
        stage = 'UPLOAD_FAILED'
        for offset in range(0, len(punches), 100):
            post(CONTROL + '/renew', lease)
            try:
                result = post('/api/hr/integrations/sql-attendance/device-punches', {'punches': punches[offset:offset + 100]})
            except HTTPError as error:
                try:
                    details = json.load(error).get('error', {}).get('details', {})
                    remember_failures(details.get('failures', []))
                    if details.get('summary'):
                        count += len(punches[offset:offset + 100])
                    for key in summary:
                        summary[key] += int(details.get('summary', {}).get(key, 0))
                except (ValueError, AttributeError, KeyError, TypeError):
                    pass
                raise
            if result.get('failed'):
                raise RuntimeError('Some punches could not be imported')
            for key in summary:
                summary[key] += int(result.get(key, 0))
            remember_failures(result.get('failures', []))
            count += len(punches[offset:offset + 100]) - result.get('skipped', 0)
        post(CONTROL + '/finish', {**lease, 'success': True, 'count': count, 'failures': list(failures.values()), **summary})
        print(f"Synced {count} events from {job['fromDate']} to {job['toDate']}")
    except Exception:
        try:
            post(CONTROL + '/finish', {**lease, 'success': False, 'count': count, 'errorCode': stage, 'failures': list(failures.values()), **summary})
        except Exception:
            pass
        raise


if __name__ == '__main__':
    with open(ROOT / 'worker.lock', 'a+b') as lock:
        try:
            lock.seek(0)
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            run()
        except Exception as error:
            print(f'Attendance sync failed: {error}', file=sys.stderr)
            sys.exit(1)

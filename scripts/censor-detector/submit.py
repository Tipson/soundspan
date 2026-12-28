"""Submit analyzer results, never audio, to an explicitly selected SoundSpan API."""

import argparse
import datetime
import json
import os
import time
from email.utils import parsedate_to_datetime
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

_RETRYABLE = {0, 429, 502, 503, 504}
_MAX_ATTEMPTS = 3
_MAX_WAIT_SECONDS = 30
_FIELDS = frozenset({
    'trackId', 'referenceTrackId', 'source', 'sourceVersion', 'analyzerVersion',
    'currentSha256', 'referenceSha256', 'match', 'priority', 'probability', 'events',
})


def endpoint_url(origin):
    """Use a fixed path and never attach the admin token to arbitrary URLs."""
    if not origin or any(ord(char) <= 32 or char in '\\?#' for char in origin):
        raise ValueError('expected a SoundSpan origin')
    parsed = urlsplit(origin)
    if (
        not parsed.hostname or parsed.username is not None or parsed.path not in ('', '/')
        or parsed.port == 0
        or not (parsed.scheme == 'https' or (
            parsed.scheme == 'http' and parsed.hostname in {'127.0.0.1', '::1'}
        ))
    ):
        raise ValueError('use an HTTPS origin or an HTTP loopback address')
    return f'{parsed.scheme}://{parsed.netloc}/api/track-audio/analyses'


def _delay(retry_after, attempt, now):
    if retry_after is not None:
        try:
            if retry_after.isascii() and retry_after.isdecimal():
                return int(retry_after)
            date = parsedate_to_datetime(retry_after)
            return max(0, (date - now()).total_seconds())
        except (ValueError, TypeError, OverflowError):
            pass
    return 2 ** attempt


def submit_rows(rows, post, *, sleep=time.sleep, now=lambda: datetime.datetime.now(datetime.timezone.utc)):
    """Import sequentially with finite retries; HTTP 429 never fans out."""
    sent, failed = 0, []
    for index, row in enumerate(rows, start=1):
        for attempt in range(_MAX_ATTEMPTS):
            status, retry_after = post(row)
            if status not in _RETRYABLE or attempt + 1 == _MAX_ATTEMPTS:
                break
            delay = _delay(retry_after, attempt, now)
            if delay > _MAX_WAIT_SECONDS:
                break
            sleep(delay)
        if status == 200:
            sent += 1
        else:
            failed.append({'row': index, 'status': status})
            if status in {401, 403} or status in _RETRYABLE or 300 <= status < 400:
                return {'sent': sent, 'failed': failed, 'remaining': len(rows) - index}
    return {'sent': sent, 'failed': failed, 'remaining': 0}


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def main(argv=None):
    """Read one private batch report and send only its ready records."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('report', type=Path)
    parser.add_argument('--origin', required=True)
    args = parser.parse_args(argv)
    try:
        url = endpoint_url(args.origin)
    except ValueError:
        parser.error('expected an HTTPS origin, or an HTTP loopback address')
    token = os.environ.get('SOUNDSPAN_ADMIN_TOKEN', '')
    if not token.isascii() or any(not 33 <= ord(char) <= 126 for char in token) or not token:
        parser.error('set SOUNDSPAN_ADMIN_TOKEN in a protected environment')
    try:
        with args.report.open('rb') as file:
            limit = 5 * 1024 * 1024
            contents = file.read(limit + 1)
        if len(contents) > limit:
            raise ValueError
        report = json.loads(contents)
        rows = report['ready']
        if not isinstance(rows, list) or not 1 <= len(rows) <= 80 or any(
            not isinstance(row, dict) or row.keys() != _FIELDS for row in rows
        ):
            raise ValueError
    except (OSError, ValueError, KeyError, TypeError):
        parser.error('expected a bounded analyzer report containing 1–80 ready rows')

    opener = build_opener(ProxyHandler({}), _NoRedirect())

    def post(row):
        request = Request(url, method='POST', data=json.dumps(row).encode('utf-8'), headers={
            'Authorization': f'Bearer {token}', 'Content-Type': 'application/json',
        })
        try:
            with opener.open(request, timeout=10) as response:
                return response.status, response.headers.get('Retry-After')
        except HTTPError as error:
            error.close()
            return error.code, error.headers.get('Retry-After')
        except (OSError, URLError):
            return 0, None

    result = submit_rows(rows, post)
    print(json.dumps(result))
    return int(bool(result['failed']))


if __name__ == '__main__':
    raise SystemExit(main())

"""Submit analyzer results, never audio, to an explicitly selected SoundSpan API."""

import argparse
import datetime
import http.client
import json
import os
import re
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
_AB_FIELD = 'candidateLibraryTrackId'
TOKEN_ENV = 'SOUNDSPAN_ADMIN_TOKEN'
_MAX_PLAYED_BYTES = 128 * 1024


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


def retry_request(post, *, sleep=time.sleep, now=lambda: datetime.datetime.now(datetime.timezone.utc),
                  defer=None):
    """Retry one request; optionally persist backoff even past this invocation."""
    for attempt in range(_MAX_ATTEMPTS):
        response = post()
        status, retry_after = response[:2]
        if status not in _RETRYABLE:
            break
        delay = _delay(retry_after, attempt, now)
        if defer is not None:
            defer(delay)
        if delay > _MAX_WAIT_SECONDS or attempt + 1 == _MAX_ATTEMPTS:
            break
        sleep(delay)
    return response


def stops_queue(status):
    """Do not continue a queue after authorization, redirect or transport failures."""
    return status in {401, 403} or status in _RETRYABLE or 300 <= status < 400


def submit_rows(rows, post, *, sleep=time.sleep, now=lambda: datetime.datetime.now(datetime.timezone.utc)):
    """Import sequentially with finite retries; HTTP 429 never fans out."""
    sent, failed = 0, []
    for index, row in enumerate(rows, start=1):
        status, _ = retry_request(lambda: post(row), sleep=sleep, now=now)
        if status == 200:
            sent += 1
        else:
            failed.append({'row': index, 'status': status})
            if stops_queue(status):
                return {'sent': sent, 'failed': failed, 'remaining': len(rows) - index}
    return {'sent': sent, 'failed': failed, 'remaining': 0}


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class SoundSpanApi:
    """POST JSON only to the analyses/import and played endpoints of one origin."""

    def __init__(self, origin, token):
        self.endpoint = endpoint_url(origin)
        if not token or not token.isascii() or any(not 33 <= ord(char) <= 126 for char in token):
            raise ValueError(f'set {TOKEN_ENV} in a protected environment')
        self._token = token
        self._opener = build_opener(ProxyHandler({}), _NoRedirect())

    def post(self, payload, *, played=False):
        url = self.endpoint + ('/played' if played else '')
        request = Request(url, method='POST', data=json.dumps(payload, allow_nan=False).encode(), headers={
            'Authorization': f'Bearer {self._token}', 'Content-Type': 'application/json',
        })
        try:
            with self._opener.open(request, timeout=10) as response:
                body = response.read(_MAX_PLAYED_BYTES + 1) if played and response.status == 200 else b''
                return response.status, response.headers.get('Retry-After'), body
        except HTTPError as error:
            error.close()
            return error.code, error.headers.get('Retry-After'), b''
        except (OSError, URLError, http.client.HTTPException):
            return 0, None, b''

    def played_targets(self, body, requested):
        """Accept only bounded, unambiguous counters for exactly requested identities."""
        if len(body) > _MAX_PLAYED_BYTES:
            raise ValueError('oversized played response')
        response = json.loads(body)
        rows = response.get('played') if isinstance(response, dict) else None
        if not isinstance(rows, list) or len(rows) > len(requested):
            raise ValueError('invalid played response')
        seen, played = set(), set()
        for item in rows:
            if (not isinstance(item, dict) or not isinstance(item.get('source'), str)
                    or not isinstance(item.get('trackId'), str) or type(item.get('playCount')) is not int
                    or item['playCount'] < 0):
                raise ValueError('invalid played response')
            key = (item['source'], item['trackId'])
            if key not in requested or key in seen:
                raise ValueError('invalid played response identity')
            seen.add(key)
            if item['playCount'] > 0:
                played.add(key)
        return played


def _valid_payload(row):
    if not isinstance(row, dict) or row.keys() - {_AB_FIELD} != _FIELDS:
        return False
    if _AB_FIELD not in row:
        return True
    value = row[_AB_FIELD]
    return isinstance(value, str) and re.fullmatch(r'[A-Za-z0-9_-]{1,256}', value) is not None


def main(argv=None):
    """Read one private batch report and send only its ready records."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('report', type=Path)
    parser.add_argument('--origin', required=True)
    args = parser.parse_args(argv)
    try:
        api = SoundSpanApi(args.origin, os.environ.get(TOKEN_ENV, ''))
    except ValueError as error:
        parser.error(str(error))
    try:
        with args.report.open('rb') as file:
            limit = 5 * 1024 * 1024
            contents = file.read(limit + 1)
        if len(contents) > limit:
            raise ValueError
        report = json.loads(contents)
        rows = report['ready']
        if not isinstance(rows, list) or not 1 <= len(rows) <= 80 or any(
            not _valid_payload(row) for row in rows
        ):
            raise ValueError
    except (OSError, ValueError, KeyError, TypeError):
        parser.error('expected a bounded analyzer report containing 1–80 ready rows')

    result = submit_rows(rows, lambda row: api.post(row)[:2])
    print(json.dumps(result))
    return int(bool(result['failed']))


if __name__ == '__main__':
    raise SystemExit(main())

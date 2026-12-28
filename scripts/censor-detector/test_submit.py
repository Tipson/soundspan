"""Behavioral tests for delivery of existing comparison reports."""

import datetime
import unittest
from email.utils import format_datetime
from unittest.mock import Mock

from submit import endpoint_url, submit_rows


class SubmitTests(unittest.TestCase):
    def test_submit_continues_after_an_invalid_row(self):
        post = Mock(side_effect=[(400, None), (200, None)])
        result = submit_rows([{"trackId": "a"}, {"trackId": "b"}], post)
        self.assertEqual(result, {"sent": 1, "failed": [{"row": 1, "status": 400}], "remaining": 0})

    def test_retry_after_seconds_and_http_date(self):
        now = datetime.datetime(2026, 12, 28, tzinfo=datetime.timezone.utc)
        retry_date = format_datetime(now + datetime.timedelta(seconds=7), usegmt=True)
        post = Mock(side_effect=[(429, "2"), (503, retry_date), (200, None)])
        sleep = Mock()
        self.assertEqual(submit_rows([{}], post, sleep=sleep, now=lambda: now)["sent"], 1)
        self.assertEqual([call.args[0] for call in sleep.call_args_list], [2, 7])

    def test_a_long_backoff_does_not_send_another_row(self):
        post = Mock(return_value=(429, "120"))
        sleep = Mock()
        result = submit_rows([{}, {}], post, sleep=sleep)
        self.assertEqual(result, {"sent": 0, "failed": [{"row": 1, "status": 429}], "remaining": 1})
        post.assert_called_once()
        sleep.assert_not_called()

    def test_does_not_retry_non_admin_or_conflicting_result(self):
        post = Mock(side_effect=[(409, None), (403, None)])
        result = submit_rows([{}, {}, {}], post)
        self.assertEqual([item['status'] for item in result['failed']], [409, 403])
        self.assertEqual(result['remaining'], 1)
        self.assertEqual(post.call_count, 2)

    def test_admin_endpoint_accepts_only_an_origin(self):
        self.assertEqual(endpoint_url('http://127.0.0.1:3000'), 'http://127.0.0.1:3000/api/track-audio/analyses')
        self.assertEqual(endpoint_url('https://staging.example/'), 'https://staging.example/api/track-audio/analyses')
        for origin in ('http://staging.example', 'https://u:p@staging.example', 'https://staging.example?q=1',
                       'https://staging.example/music', 'https://a.example:abc', 'https://a.example\\@b.example'):
            with self.subTest(origin=origin), self.assertRaises(ValueError):
                endpoint_url(origin)


if __name__ == '__main__':
    unittest.main()

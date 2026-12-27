"""Exercise maintenance planning without deleting files or contacting providers."""

import unittest
from pathlib import Path
from threading import Lock
from unittest.mock import Mock, patch

import ytmusic_spool_policy as policy

DAY = 86400
NOW = 20 * DAY


def entry(index: int, age: int) -> policy.Entry:
    return policy.Entry(Path(f"{index:011}-HIGH.webm"), 10, (NOW - age) * 10**9, index, 1)


class PolicyTests(unittest.TestCase):
    def test_idle_ttl_and_recent_floor(self) -> None:
        old, warm, fresh = entry(1, 15 * DAY), entry(2, 2 * DAY), entry(3, 60)
        rows = [warm, fresh, old]
        self.assertEqual(policy.plan(rows, 100, NOW), [(old, "ttl")])
        self.assertEqual(policy.plan(rows, 10, NOW), [(old, "ttl"), (warm, "lru")])

    def test_limit_and_batch(self) -> None:
        rows = [entry(i, DAY) for i in range(100)]
        self.assertEqual(len(policy.plan(rows, 1000, NOW)), 15)
        self.assertEqual(len(policy.plan(rows, 100, NOW)), 64)

    def test_strict_allowlist(self) -> None:
        for suffix in [".part.webm", ".soundspan-part", ".ytdl", ".json", ".webm.bak"]:
            self.assertIsNone(policy.NAME.fullmatch("abcdefghijk-HIGH" + suffix))
        self.assertIsNotNone(policy.NAME.fullmatch("abcdefghijk-HIGH.m4a"))

    def test_dry_run_and_recheck(self) -> None:
        old = entry(1, 15 * DAY)
        remove = Mock(return_value=False)
        with (
            patch.object(policy, "snapshot", return_value=[old]),
            patch.object(policy, "inspect_entry", return_value=entry(1, 2)),
        ):
            result = policy.sweep(Path("/unused"), 100)
            self.assertEqual(result["planned_bytes"], 10)
            self.assertEqual(result["removed_bytes"], 0)
            with self.assertRaises(ValueError):
                policy.sweep(Path("/unused"), 100, remove)
            policy.sweep(Path("/unused"), 100, remove, Lock())
            remove.assert_not_called()
        with (
            patch.object(policy, "snapshot", return_value=[old]),
            patch.object(policy, "inspect_entry", return_value=old),
        ):
            result = policy.sweep(Path("/unused"), 100, remove, Lock())
            remove.assert_called_once_with(old.path)
            self.assertEqual(result["removed_bytes"], 0)
            lock = Lock()
            result = policy.sweep(Path("/unused"), 100, lambda _: lock.locked(), lock)
            self.assertEqual(result["removed_bytes"], 10)

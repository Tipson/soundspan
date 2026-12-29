"""Synthetic behavioral tests for offline manifest discovery."""

import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


SCRIPT = Path(__file__).with_name("discover.py")


def original(track_id, *, title="Песня", artist="Исполнитель", duration=180, path=None):
    return {
        "trackId": track_id,
        "title": title,
        "artist": artist,
        "duration": duration,
        "relativePath": path if path is not None else f"audio/{track_id}.flac",
    }


def candidate(track_id, *, source="library", version="v1", **kwargs):
    return {**original(track_id, **kwargs), "source": source, "sourceVersion": version}


class DiscoveryTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def run_discovery(self, originals, candidates, out="out"):
        inputs = (self.root / "originals.json", self.root / "candidates.json")
        for path, records in zip(inputs, (originals, candidates)):
            path.write_text(json.dumps(records), encoding="utf-8")
        output = self.root / out
        result = subprocess.run(
            [sys.executable, str(SCRIPT), "--originals", str(inputs[0]),
             "--candidates", str(inputs[1]), "--out-dir", str(output)],
            capture_output=True, encoding="utf-8", check=False,
        )
        return result, output

    def read_rows(self, output):
        return [row for path in sorted(output.glob("manifest-*.json"))
                for row in json.loads(path.read_text(encoding="utf-8"))]

    def test_exact_unicode_matching_and_batch_contract(self):
        ref = original("ref", title="Café — Live", artist="Björk & Co", path="Музыка/ref.flac")
        good = candidate("current", source="vk", title=" CAFE\u0301  — LIVE ",
                         artist=" bjo\u0308rk\t& co ", duration=172)
        variants = [
            good,
            candidate("key", title="Cafe — Live", artist=ref["artist"]),
            candidate("subtitle", title="Café", artist=ref["artist"]),
            candidate("punctuation", title="Café - Live", artist=ref["artist"]),
            candidate("credit", title=ref["title"], artist="Björk"),
        ]
        result, output = self.run_discovery([ref], variants)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.read_rows(output), [{
            "trackId": "current", "referenceTrackId": "ref", "source": "vk",
            "sourceVersion": "v1", "candidate": "audio/current.flac", "reference": "Музыка/ref.flac",
        }])
        stats = json.loads(result.stdout)
        self.assertEqual(stats["candidates"], 5)
        self.assertEqual(stats["paired"], 1)
        self.assertEqual(stats["noMetadataMatch"], 4)
        self.assertEqual(stats["referenceCoverage"], {"total": 1, "paired": 1, "unpaired": 0})

    def test_self_exclusion_is_source_specific_and_versions_stay_distinct(self):
        refs = [original("same"), original("other", title="Другая")]
        variants = [candidate("same", source=source, version=version)
                    for source, version in [("library", "v1"), ("youtube", "v1"),
                                            ("vk", "v1"), ("vk", "v2"), ("yandex", "v1")]]
        result, output = self.run_discovery(refs, variants)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual({(row["source"], row["trackId"], row["sourceVersion"])
                          for row in self.read_rows(output)},
                         {("youtube", "same", "v1"), ("vk", "same", "v1"),
                          ("vk", "same", "v2"), ("yandex", "same", "v1")})
        stats = json.loads(result.stdout)
        self.assertEqual(stats["sameCatalogTrack"], 1)
        self.assertEqual(stats["bySource"]["library"]["sameCatalogTrack"], 1)
        self.assertEqual(stats["bySource"]["vk"]["paired"], 2)
        self.assertEqual(stats["referenceCoverage"], {"total": 2, "paired": 1, "unpaired": 1})

    def test_duration_only_excludes_gross_mismatches_and_does_not_break_ties(self):
        refs = [original("a", duration=180), original("b", duration=182),
                original("long", duration=260)]
        variants = [candidate("tie", duration=180), candidate("wrong", duration=171),
                    candidate("fits", duration=262)]
        result, output = self.run_discovery(refs, variants)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([(row["trackId"], row["referenceTrackId"]) for row in self.read_rows(output)],
                         [("fits", "long")])
        stats = json.loads(result.stdout)
        self.assertEqual(stats["ambiguous"], 1)
        self.assertEqual(stats["durationMismatch"], 1)
        self.assertEqual(stats["paired"], 1)

    def test_self_match_does_not_hide_another_reference(self):
        refs = [original("same"), original("other")]
        result, output = self.run_discovery(refs, [candidate("same")])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.read_rows(output)[0]["referenceTrackId"], "other")

    def test_unknown_durations_do_not_enter_batch_or_hide_reference_uncertainty(self):
        refs = [original("known"), original("unknown", duration=None),
                original("zero", title="Zero", duration=0)]
        missing_ref = original("missing", title="Missing")
        del missing_ref["duration"]
        refs.append(missing_ref)
        missing_candidate = candidate("no-key", title="Different")
        del missing_candidate["duration"]
        variants = [candidate("could-be-either"), candidate("null", duration=None),
                    candidate("zero", title="Zero", duration=0, source="vk"),
                    candidate("only-unknown-ref", title="Missing"), missing_candidate]
        result, output = self.run_discovery(refs, variants)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.read_rows(output), [])
        stats = json.loads(result.stdout)
        self.assertEqual(stats["durationUnknown"], 4)
        self.assertEqual(stats["noMetadataMatch"], 1)
        self.assertEqual(stats["unknownOriginalDurations"], 3)
        self.assertEqual(stats["unknownCandidateDurations"], 3)

    def test_shards_are_byte_deterministic_and_limit_is_global(self):
        variants = [candidate(f"c{index:03d}") for index in range(161)]
        ref = original("ref")
        first, one = self.run_discovery([ref], variants, "one")
        second, two = self.run_discovery([ref], list(reversed(variants)), "two")
        self.assertEqual(first.returncode, 0, first.stderr)
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertEqual(first.stdout, second.stdout)
        shards = sorted(one.iterdir())
        self.assertEqual([path.name for path in shards],
                         ["manifest-0001.json", "manifest-0002.json", "manifest-0003.json"])
        self.assertEqual([len(json.loads(path.read_bytes())) for path in shards], [80, 80, 1])
        self.assertEqual([path.read_bytes() for path in shards],
                         [(two / path.name).read_bytes() for path in shards])
        self.assertEqual(len(self.read_rows(one)), 161)

    def test_long_unicode_paths_also_obey_batch_byte_limit(self):
        path = ("音" * 200 + "/") * 5 + "track.flac"
        variants = [candidate(f"c{index:03d}", path=path) for index in range(80)]
        result, output = self.run_discovery([original("ref", path=path)], variants)
        self.assertEqual(result.returncode, 0, result.stderr)
        shards = sorted(output.iterdir())
        self.assertGreater(len(shards), 1)
        self.assertTrue(all(path.stat().st_size <= 256 * 1024 for path in shards))
        self.assertEqual(len(self.read_rows(output)), 80)

    def test_invalid_relative_paths_fail_closed_for_both_exports(self):
        bad = ["../escape.flac", "folder/../escape.flac", "/etc/audio.flac",
               "//host/share/file", "C:drive.flac", "C:\\drive\\file.flac",
               "folder\\escape.flac", "https://example.test/a.flac", "folder//file",
               "folder/./file", "folder/file\u0000.flac", "", "folder/",
               "bad?.flac", "photo.png", "x" * 1024 + ".flac"]
        for index, path in enumerate(bad):
            for field in ("originals", "candidates"):
                with self.subTest(path=path, field=field):
                    ref_path = path if field == "originals" else None
                    candidate_path = path if field == "candidates" else None
                    result, output = self.run_discovery([original("ref", path=ref_path)],
                                                        [candidate("candidate", path=candidate_path)],
                                                        out=f"{field}-{index}")
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn(f"{field}[0].relativePath", result.stderr)
                    self.assertFalse(output.exists())

    def test_malformed_records_are_not_silently_counted_as_unmatched(self):
        ref, variant = original("ref"), candidate("candidate")
        malformed = [{"tracks": []}, [{**variant, "duration": True}],
                     [{**variant, "duration": float("inf")}], [{**variant, "duration": -1}],
                     [{**variant, "duration": 10 ** 400}], [{**variant, "trackId": "x" * 129}],
                     [{**variant, "source": "spotify"}], [{**variant, "sourceVersion": " "}],
                     [{**variant, "sourceVersion": "https://example.test/"}],
                     [{**variant, "sourceVersion": " v2 "}],
                     [{**variant, "title": "\ud800"}], [{}]]
        for index, export in enumerate(malformed):
            with self.subTest(export=export):
                result, output = self.run_discovery([ref], export, out=f"malformed-{index}")
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("candidates", result.stderr)
                self.assertFalse(output.exists())

    def test_conflicting_versions_fail_and_repeated_rows_are_counted(self):
        ref, variant = original("ref"), candidate("candidate")
        result, output = self.run_discovery([ref], [variant, {**variant, "relativePath": "other.flac"}])
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("conflicting identity", result.stderr)
        self.assertFalse(output.exists())
        result, output = self.run_discovery([ref, ref], [variant, variant])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(self.read_rows(output)), 1)
        stats = json.loads(result.stdout)
        self.assertEqual(stats["duplicateOriginalRows"], 1)
        self.assertEqual(stats["duplicateCandidateRows"], 1)

    def test_no_pairs_and_no_overwrite(self):
        first, output = self.run_discovery([original("ref")], [])
        self.assertEqual(first.returncode, 0, first.stderr)
        self.assertEqual(list(output.iterdir()), [])
        self.assertEqual(json.loads(first.stdout)["shards"], 0)
        marker = output / "manifest-0001.json"
        marker.write_bytes(b"old\n")
        result, _ = self.run_discovery([original("ref")], [candidate("candidate")])
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(marker.read_bytes(), b"old\n")


if __name__ == "__main__":
    unittest.main()

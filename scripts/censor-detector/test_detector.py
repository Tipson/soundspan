"""Offline controls use generated noise and test tones, never catalogue audio."""

import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import wave

import imageio_ffmpeg
import numpy as np

import batch
from pair_metrics import RATE, analyze


def signal(seed=42):
    rng = np.random.default_rng(seed)
    t = np.arange(15 * RATE) / RATE
    return (rng.normal(0, .1, t.size) * (1 + .6 * np.sin(t * 3.2))).astype(np.float32)


class ComparisonTests(unittest.TestCase):
    def test_equal_with_gain_and_leading_padding(self):
        ref = signal()
        lag = int(.217 * RATE)
        result = analyze(ref, np.r_[np.zeros(lag), ref * .7])
        self.assertEqual(result['match'], 'same_recording')
        self.assertEqual(result['diagnostics']['lagMs'], 217)
        self.assertEqual(result['events'], [])
        self.assertEqual(result['priority'], 0)

    def test_tone_and_silence_replacement_on_both_time_axes(self):
        ref = signal()
        lag = int(.217 * RATE)
        edited = np.r_[np.zeros(lag), ref * .7]
        edited[lag + 5 * RATE:lag + 5 * RATE + RATE // 2] = 0
        edited[lag + 9 * RATE:lag + 9 * RATE + RATE // 2] = .2 * np.sin(
            2 * np.pi * 1013 * np.arange(RATE // 2) / RATE
        )
        result = analyze(ref, edited)
        self.assertEqual(result['match'], 'same_recording')
        self.assertGreater(result['priority'], 0)
        self.assertEqual([event['kind'] for event in result['events']], ['silence', 'tone'])
        for expected, event in zip((5000, 9000), result['events']):
            self.assertLessEqual(abs(event['referenceStartMs'] - expected), 60)
            self.assertLessEqual(abs(event['referenceEndMs'] - (expected + 500)), 60)
            self.assertEqual(event['startMs'] - event['referenceStartMs'], 217)
            self.assertEqual(event['endMs'] - event['referenceEndMs'], 217)

    def test_unrelated_vs_unverifiable(self):
        a, b = signal(), signal(43)
        short = a[:RATE]
        periodic = .2 * np.sin(2 * np.pi * 1000 * np.arange(len(a)) / RATE)
        inserted = np.r_[a[:7 * RATE], np.zeros(RATE // 2), a[7 * RATE:]]
        for candidate, reference, expected in (
            (b, a, 'different_recording'),
            (short, short, 'uncertain'),
            (periodic, periodic, 'uncertain'),
            (np.zeros(len(a)), a, 'uncertain'),
            (inserted, a, 'uncertain'),
        ):
            with self.subTest(match=expected, size=len(candidate)):
                result = analyze(reference, candidate)
                self.assertEqual(result['match'], expected)
                self.assertEqual(result['events'], [])
                self.assertIsNone(result['priority'])


class BatchTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.reference = self.root / 'reference'
        self.current = self.root / 'current'
        self.cache = self.root / 'cache'
        for directory in (self.reference, self.current, self.cache):
            directory.mkdir()
        self.wav(self.reference / 'Оригинал.wav', signal())
        self.wav(self.current / 'Версия.wav', signal())

    @staticmethod
    def wav(path, samples):
        with wave.open(str(path), 'wb') as audio:
            audio.setparams((1, 2, RATE, 0, 'NONE', 'not compressed'))
            audio.writeframes((samples * 32767).astype('<i2').tobytes())

    @staticmethod
    def row(**changes):
        return {'trackId': '-123_456', 'referenceTrackId': 'test-library-reference',
                'source': 'vk', 'sourceVersion': 'operator-snapshot-1',
                'reference': 'Оригинал.wav', 'candidate': 'Версия.wav', **changes}

    def run_cli(self, rows):
        manifest, output = self.root / 'pairs.json', self.root / 'report.json'
        manifest.write_text(json.dumps(rows, ensure_ascii=False), encoding='utf-8-sig')
        result = subprocess.run(
            [sys.executable, '-B', str(Path(batch.__file__)), str(manifest),
             '--reference-root', str(self.reference), '--candidate-root', str(self.current),
             '--cache-dir', str(self.cache), '--output', str(output)],
            capture_output=True, text=True, timeout=30,
        )
        return result, output

    def test_reencoded_audio_and_errors_generate_ready_only_report(self):
        current = self.current / 'Перекодированная.mp3'
        subprocess.run(
            [imageio_ffmpeg.get_ffmpeg_exe(), '-v', 'error', '-nostdin', '-threads', '1',
             '-i', str(self.current / 'Версия.wav'), '-ar', '44100', '-c:a', 'libmp3lame',
             '-b:a', '96k', str(current)], check=True, timeout=10,
        )
        (self.current / 'broken.wav').write_bytes(b'not audio')
        (self.current / 'escape.wav').symlink_to(self.reference / 'Оригинал.wav')
        edited = signal()
        edited[5 * RATE:5 * RATE + RATE // 2] = 0
        self.wav(self.current / 'edited.wav', edited)
        result, output = self.run_cli([
            self.row(candidate='missing.wav'), self.row(candidate='broken.wav'),
            self.row(candidate='https://invalid.example/private'), self.row(candidate='escape.wav'),
            self.row(candidate=current.name), self.row(candidate='edited.wav'),
        ])
        self.assertEqual(result.returncode, 0, result.stderr)
        text = output.read_text(encoding='utf-8')
        for hidden in ('https://', str(self.root), current.name, 'broken.wav', 'Оригинал.wav'):
            self.assertNotIn(hidden, text + result.stderr)
        report = json.loads(text)
        self.assertEqual(report['errors'], [
            {'row': 1, 'code': 'candidate_unavailable'},
            {'row': 2, 'code': 'candidate_decode_failed'},
            {'row': 3, 'code': 'invalid_row'},
            {'row': 4, 'code': 'invalid_row'},
        ])
        self.assertEqual([x['row'] for x in report['diagnostics']], [5, 6])
        clean, changed = report['ready']
        self.assertEqual(clean, {
            **{k: self.row()[k] for k in ('trackId', 'referenceTrackId', 'source', 'sourceVersion')},
            'analyzerVersion': batch.ANALYZER_VERSION,
            'currentSha256': hashlib.sha256(current.read_bytes()).hexdigest(),
            'referenceSha256': hashlib.sha256((self.reference / 'Оригинал.wav').read_bytes()).hexdigest(),
            'match': 'same_recording', 'priority': 0, 'probability': None, 'events': [],
        })
        self.assertEqual(set(changed), set(clean))
        self.assertEqual(changed['match'], 'same_recording')
        self.assertIsNone(changed['probability'])
        self.assertGreater(changed['priority'], 0)
        self.assertNotEqual(clean['currentSha256'], changed['currentSha256'])
        (event,) = changed['events']
        self.assertEqual(event.pop('kind'), 'silence')
        self.assertEqual(set(event), {'startMs', 'endMs', 'referenceStartMs', 'referenceEndMs'})
        self.assertTrue(all(type(ms) is int for ms in event.values()))
        self.assertGreater(event['endMs'], event['startMs'])
        self.assertGreater(event['referenceEndMs'], event['referenceStartMs'])

    def test_cache_uses_both_content_hashes_and_algorithm_but_not_row_metadata(self):
        def run(row):
            return batch.process([row], self.reference, self.current, self.cache)

        original = run(self.row())['ready'][0]
        with patch.object(batch, 'analyze', wraps=analyze) as compare:
            cached = run(self.row(trackId='-123_789', sourceVersion='operator-snapshot-2'))
            self.assertTrue(cached['diagnostics'][0]['cacheHit'])
            self.assertEqual(cached['ready'][0], {**original, 'trackId': '-123_789',
                                                   'sourceVersion': 'operator-snapshot-2'})
            compare.assert_not_called()
            self.wav(self.current / 'Версия.wav', .5 * signal())
            self.assertFalse(run(self.row())['diagnostics'][0]['cacheHit'])
            self.wav(self.reference / 'Оригинал.wav', .7 * signal())
            self.assertFalse(run(self.row())['diagnostics'][0]['cacheHit'])
            with patch.object(batch, 'ANALYZER_VERSION', 'updated'):
                self.assertFalse(run(self.row())['diagnostics'][0]['cacheHit'])
            self.assertEqual(compare.call_count, 3)

    def test_invalid_cached_entry_is_recomputed(self):
        batch.process([self.row()], self.reference, self.current, self.cache)
        (entry,) = list(self.cache.iterdir())
        entry.write_text('{"result": {"match": "same_recording", "events": []}}')
        report = batch.process([self.row()], self.reference, self.current, self.cache)
        self.assertEqual(len(report['ready']), 1)
        self.assertFalse(report['diagnostics'][0]['cacheHit'])

    def test_analyzer_error_not_cached_and_does_not_stop_later_rows(self):
        with patch.object(batch, 'analyze', side_effect=[ValueError(), analyze(signal(), signal())]):
            report = batch.process([self.row(), self.row()], self.reference, self.current, self.cache)
        self.assertEqual(report['errors'], [{'row': 1, 'code': 'analysis_failed'}])
        self.assertEqual(len(report['ready']), 1)
        self.assertFalse(report['diagnostics'][0]['cacheHit'])

    def test_manifest_limit_and_existing_report(self):
        result, output = self.run_cli([self.row()] * 81)
        self.assertEqual(result.returncode, 2)
        self.assertFalse(output.exists())
        output.write_text('leave intact', encoding='utf-8')
        result, _ = self.run_cli([self.row()])
        self.assertEqual(result.returncode, 2)
        self.assertEqual(output.read_text(encoding='utf-8'), 'leave intact')

    def test_only_api_valid_ids_and_versions_reach_ready(self):
        rows = [self.row(**changes) for changes in (
            {'trackId': 'vk:-123_456'}, {'referenceTrackId': 'not:a:library:id'},
            {'sourceVersion': 'has a space'}, {'sourceVersion': 'x' * 97},
            {'source': 'youtube'}, {'source': 'youtube', 'trackId': 'aBcD_eF-gHi'},
            {'source': 'library', 'trackId': 'a' * 256}, {'source': 'yandex', 'trackId': '123'},
        )]
        report = batch.process(rows, self.reference, self.current, self.cache)
        self.assertEqual(report['errors'], [{'row': i, 'code': 'invalid_row'} for i in range(1, 6)])
        self.assertEqual([x['source'] for x in report['ready']], ['youtube', 'library', 'yandex'])


if __name__ == '__main__':
    unittest.main()

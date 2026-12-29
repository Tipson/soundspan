"""Synthetic local-loopback tests for the periodic comparison worker."""

from contextlib import redirect_stdout
import io
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import sqlite3
import tempfile
from threading import Thread
import unittest
from unittest.mock import patch

import automate
import batch
import discover


ANALYSES = '/api/track-audio/analyses'
PLAYED = ANALYSES + '/played'


def row(track='candidate', *, source='library', **overrides):
    return {'trackId': track, 'referenceTrackId': 'original', 'source': source,
            'sourceVersion': 'v1', 'candidate': f'{track}.wav', 'reference': 'original.wav', **overrides}


class AutomateTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.ref = self.root / 'refs'
        self.cur = self.root / 'current'
        self.state = self.root / 'state'
        self.manifest = self.root / 'manifest.json'
        self.ref.mkdir()
        self.cur.mkdir()
        (self.ref / 'original.wav').write_bytes(b'synthetic reference bytes')
        self.calls = []
        self.played = set()
        self.responses = {}
        fixture = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                payload = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                fixture.calls.append((self.path, payload, self.headers['Authorization']))
                if self.path in fixture.responses:
                    status, headers, body = fixture.responses[self.path]
                elif self.path == PLAYED:
                    status, headers, body = 200, {}, {'played': [dict(target, playCount=3)
                        for target in payload['targets'] if (target['source'], target['trackId']) in fixture.played]}
                else:
                    status, headers, body = 200, {}, {'id': 'stored'}
                self.send_response(status)
                for name, value in headers.items():
                    self.send_header(name, value)
                self.end_headers()
                self.wfile.write(json.dumps(body).encode())

            def log_message(self, *_):
                pass

        with_server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        thread = Thread(target=with_server.serve_forever, kwargs={'poll_interval': 0.02}, daemon=True)
        thread.start()
        self.addCleanup(with_server.server_close)
        self.addCleanup(with_server.shutdown)
        self.origin = f'http://127.0.0.1:{with_server.server_port}'
        self.args = [str(self.manifest), '--reference-root', str(self.ref), '--candidate-root', str(self.cur),
                     '--state-dir', str(self.state), '--origin', self.origin]
        self.addCleanup(patch.stopall)
        patch.dict('os.environ', {'SOUNDSPAN_ADMIN_TOKEN': 'synthetic-test-token'}).start()
        self.compare = patch.object(batch, 'compare_pair', side_effect=self.fake_compare).start()

    def fake_compare(self, reference, candidate, _cache_dir):
        _, ref_hash = batch.file_bytes(reference, 'reference')
        _, cur_hash = batch.file_bytes(candidate, 'candidate')
        return {'match': 'same_recording', 'priority': 0, 'events': [], 'diagnostics': {}}, False, ref_hash, cur_hash

    def execute(self, rows):
        self.manifest.write_text(json.dumps(rows), encoding='utf-8')
        result = io.StringIO()
        with redirect_stdout(result):
            code = automate.main(self.args)
        return code, json.loads(result.getvalue())

    def posts(self):
        return [payload for route, payload, _ in self.calls if route == ANALYSES]

    def test_only_available_played_targets_reach_dsp_and_missing_is_retried(self):
        shared = 'abcdef12345'
        fixtures = [row(shared, source='youtube'), row(shared), row('missing'),
                    row('no-reference', reference='absent.wav')]
        self.played.update({('youtube', shared), ('library', 'missing'), ('library', 'no-reference')})
        for name in (shared, 'no-reference'):
            (self.cur / f'{name}.wav').write_bytes(b'existing bytes')
        code, report = self.execute(fixtures)
        self.assertEqual(code, 0)
        self.assertEqual((report['missingCurrent'], report['missingReference'], report['unplayed']), (1, 1, 1))
        self.assertEqual(self.calls[0][:2], (PLAYED, {'targets': [
            {'source': 'youtube', 'trackId': shared}, {'source': 'library', 'trackId': shared}]}))
        self.assertEqual([payload['source'] for payload in self.posts()], ['youtube'])
        self.compare.assert_called_once()
        (self.cur / 'missing.wav').write_bytes(b'now present')
        self.assertEqual(self.execute(fixtures)[0], 0)
        self.assertEqual([payload['trackId'] for payload in self.posts()], [shared, 'missing'])
        self.assertTrue(all(auth == 'Bearer synthetic-test-token' for _, _, auth in self.calls))
        self.assertTrue(all('relativePath' not in payload and 'candidate' not in payload for payload in self.posts()))

    def test_checkpoint_keys_bytes_version_and_explicit_ab(self):
        self.played.add(('library', 'candidate'))
        media = self.cur / 'candidate.wav'
        media.write_bytes(b'first bytes')
        self.assertEqual(self.execute([row()])[0], 0)
        self.assertEqual(self.execute([row()])[1]['alreadySent'], 1)
        self.assertEqual(len(self.posts()), 1)
        media.write_bytes(b'other bytes')
        self.assertEqual(self.execute([row()])[0], 0)
        self.assertNotEqual(self.posts()[0]['currentSha256'], self.posts()[1]['currentSha256'])
        self.assertEqual(self.execute([row(sourceVersion='v2', candidateLibraryTrackId='candidate')])[0], 0)
        self.assertEqual(self.posts()[-1]['sourceVersion'], 'v2')
        self.assertEqual(self.posts()[-1]['candidateLibraryTrackId'], 'candidate')
        self.assertNotIn('candidateLibraryTrackId', self.posts()[0])

    def test_equal_ids_and_hashes_from_different_sources_have_independent_checkpoints(self):
        shared = 'abcdef12345'
        fixtures = [row(shared), row(shared, source='youtube')]
        self.played.update({('library', shared), ('youtube', shared)})
        (self.cur / f'{shared}.wav').write_bytes(b'identical bytes')
        self.assertEqual(self.execute(fixtures)[1]['sent'], 2)
        self.assertEqual(self.execute(fixtures)[1]['alreadySent'], 2)
        self.assertEqual({payload['source'] for payload in self.posts()}, {'library', 'youtube'})

    def test_long_retry_after_survives_restart_and_stops_before_dsp(self):
        (self.cur / 'candidate.wav').write_bytes(b'existing bytes')
        self.responses[PLAYED] = 429, {'Retry-After': '120'}, {}
        code, report = self.execute([row()])
        self.assertNotEqual(code, 0)
        self.assertEqual(report['errors'][0]['status'], 429)
        self.responses.clear()
        code, report = self.execute([row()])
        self.assertNotEqual(code, 0)
        self.assertGreater(report['retryInSeconds'], 0)
        self.assertEqual(len(self.calls), 1)
        self.compare.assert_not_called()

    def test_submit_error_is_not_checkpointed_and_unsafe_ab_never_reaches_api(self):
        (self.cur / 'candidate.wav').write_bytes(b'existing bytes')
        self.played.add(('library', 'candidate'))
        code, report = self.execute([row(candidateLibraryTrackId='https://invalid.test/')])
        self.assertNotEqual(code, 0)
        self.assertEqual(report['errors'][0]['code'], 'invalid_row')
        self.assertEqual(self.calls, [])
        self.responses[ANALYSES] = 400, {}, {}
        code, report = self.execute([row()])
        self.assertNotEqual(code, 0)
        self.assertEqual(report['errors'][0]['status'], 400)
        self.responses.clear()
        self.assertEqual(self.execute([row()])[1]['sent'], 1)
        self.assertEqual(len(self.posts()), 2)

    def test_submit_backoff_stops_remaining_dsp_for_this_tick(self):
        for track in ('candidate', 'another'):
            (self.cur / f'{track}.wav').write_bytes(b'existing bytes')
            self.played.add(('library', track))
        self.responses[ANALYSES] = 429, {'Retry-After': '120'}, {}
        code, report = self.execute([row(), row('another')])
        self.assertNotEqual(code, 0)
        self.assertEqual(report['errors'][0]['status'], 429)
        self.assertGreater(report['retryInSeconds'], 0)
        self.compare.assert_called_once()
        self.assertEqual(len(self.posts()), 1)

    def test_redirect_is_not_followed_and_played_response_is_validated(self):
        (self.cur / 'candidate.wav').write_bytes(b'existing bytes')
        self.responses[PLAYED] = 307, {'Location': f'{self.origin}/anything'}, {}
        self.assertNotEqual(self.execute([row()])[0], 0)
        self.assertEqual([call[0] for call in self.calls], [PLAYED])
        self.responses[PLAYED] = 200, {}, {'played': [{'source': 'library', 'trackId': 'candidate', 'playCount': True}]}
        self.assertNotEqual(self.execute([row()])[0], 0)
        self.compare.assert_not_called()

    def test_second_worker_with_same_state_dir_does_not_run(self):
        self.state.mkdir()
        with sqlite3.connect(self.state / 'worker-lock.sqlite3') as held:
            held.execute('BEGIN IMMEDIATE')
            code, report = self.execute([row()])
        self.assertNotEqual(code, 0)
        self.assertEqual(report['errors'][0]['code'], 'worker_busy')
        self.assertEqual(self.calls, [])

    def test_discovery_only_forwards_explicit_ab_mapping(self):
        original = {'trackId': 'ref', 'title': 'Track', 'artist': 'Artist', 'relativePath': 'a.wav', 'duration': 60}
        variants = [dict(original, trackId=track, source='library', sourceVersion='v1', **fields)
                    for track, fields in [('a', {'candidateLibraryTrackId': 'staged'}), ('b', {})]]
        ref_path, cur_path = self.root / 'refs.json', self.root / 'current.json'
        ref_path.write_text(json.dumps([original]), encoding='utf-8')
        cur_path.write_text(json.dumps(variants), encoding='utf-8')
        refs, _ = discover.read_export(ref_path, 'originals')
        candidates, _ = discover.read_export(cur_path, 'candidates')
        rows, _ = discover.build_manifest(refs, candidates)
        self.assertEqual(rows[0]['candidateLibraryTrackId'], 'staged')
        self.assertNotIn('candidateLibraryTrackId', rows[1])


if __name__ == '__main__':
    unittest.main()

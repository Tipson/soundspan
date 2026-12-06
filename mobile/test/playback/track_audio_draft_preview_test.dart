import 'dart:async';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:just_audio/just_audio.dart';
import 'package:soundspan/core/model/app_failure.dart';
import 'package:soundspan/core/model/track_ref.dart';
import 'package:soundspan/downloads/protected_media_fetcher.dart';
import 'package:soundspan/playback/media_gateway.dart';
import 'package:soundspan/playback/playback_controller.dart';
import 'package:soundspan/playback/playback_engine.dart';
import 'package:soundspan/playback/queue_coordinator.dart';
import 'package:soundspan/playback/resolved_media.dart';
import 'package:soundspan/playback/track_audio_draft_preview.dart';

import '../support/media_fixtures.dart';
import 'queue_coordinator_test.dart' show FakeEngine, entry;

void main() {
  test('starting a newer song cancels a preview still loading', () async {
    final authority = await mediaAuthority(Uri.parse('https://audio.example'));
    addTearDown(authority.invalidate);
    final fence = authority.requireFence();
    final gateway = MediaGateway(
      fetcher: ProtectedMediaFetcher(authority: authority),
      authority: authority,
    );
    addTearDown(gateway.close);
    final queue = QueueCoordinator(
      authority: authority,
      engine: FakeEngine(),
      prepare: (_, _) async => PreparedAudio(
        uri: Uri.parse('file:///synthetic.wav'),
        revoke: () async {},
      ),
    );
    addTearDown(queue.dispose);
    await queue.dispatch(ReplaceQueue([entry('before')], fence: fence));
    const id = '19b2ace6-d28a-4d70-9cb5-44fce755a86e';
    final player = _LoadingPlayer();
    final operation = playTrackAudioDraft(
      media: ResolvedMedia(
        ref: const LibraryTrackRef('before'),
        purpose: ResolvePurpose.playback,
        fence: fence,
        uri: fence.owner.serverOrigin.resolve(
          '/api/track-audio/versions/$id/stream',
        ),
        draftAudioVersionId: id,
      ),
      gateway: gateway,
      playback: queue,
      cancellation: MediaCancellation(),
      onPosition: (_) {},
      createPlayer: () => player,
    );
    final cancelled = expectLater(
      operation,
      throwsA(
        isA<AppFailure>().having(
          (error) => error.code,
          'code',
          'media_cancelled',
        ),
      ),
    );
    final uri = await player.loading.future.timeout(const Duration(seconds: 2));
    expect(queue.snapshot.playingIntent, isFalse);
    expect(uri.host, '127.0.0.1');

    await queue.dispatch(ReplaceQueue([entry('newer')], fence: fence));
    await cancelled;
    expect(player.disposed, isTrue);
    expect(queue.snapshot.currentEntryId, 'newer');
    expect(queue.snapshot.playingIntent, isTrue);

    final client = HttpClient();
    addTearDown(() => client.close(force: true));
    final response = await (await client.getUrl(uri)).close();
    expect(response.statusCode, 404);
    await response.drain<void>();
  });
}

final class _LoadingPlayer implements AudioPlayer {
  final loading = Completer<Uri>();
  final _pending = Completer<Duration?>();
  bool disposed = false;

  @override
  Future<Duration?> setUrl(
    String url, {
    Map<String, String>? headers,
    Duration? initialPosition,
    bool preload = true,
    dynamic tag,
  }) {
    loading.complete(Uri.parse(url));
    return _pending.future;
  }

  @override
  Future<void> dispose() async {
    disposed = true;
    _pending.complete(null);
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

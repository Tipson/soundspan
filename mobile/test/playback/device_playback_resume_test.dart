import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:soundspan/core/model/track.dart';
import 'package:soundspan/core/model/track_ref.dart';
import 'package:soundspan/core/network/api_transport.dart';
import 'package:soundspan/playback/device_playback_resume.dart';
import 'package:soundspan/playback/playback_controller.dart';

import '../support/collection_fixtures.dart';

const _device = 'android-abcdefghijklmnopqrstuvwxyz012345';
const _video = 'c0ffee12345';

const _youtube = QueueEntry(
  entryId: 'yt-occurrence',
  track: Track(
    ref: YoutubeTrackRef(_video, youtubeKind: YoutubeKind.regular),
    title: 'Песня',
    artist: 'Артист',
    duration: Duration(minutes: 3),
  ),
  context: PlayContext(surface: PlaySurface.library),
);

const _localOnly = QueueEntry(
  entryId: 'local-occurrence',
  track: Track(ref: LibraryTrackRef('local'), title: 'Local', artist: 'Artist'),
  context: PlayContext(surface: PlaySurface.library, fromDownloads: true),
);

Map<String, Object?> _remoteState({
  int duration = 180,
  Map<String, Object?> extra = const {},
}) => {
  'updatedAt': '2026-11-29T12:00:00Z',
  'state': {
    'playbackType': 'track',
    'trackId': 'yt:$_video',
    'queue': [
      {
        'itemType': 'track',
        'id': 'yt:$_video',
        'title': 'Песня',
        'artist': {'id': '', 'name': 'Артист'},
        'duration': duration,
        'mediaSource': 'youtube-direct',
        'provider': {'source': 'youtube-direct', 'youtubeVideoId': _video},
        ...extra,
      },
      {
        'itemType': 'track',
        'id': 'yt:$_video',
        'title': 'Песня',
        'artist': {'id': '', 'name': 'Артист'},
        'duration': duration,
        'mediaSource': 'youtube-direct',
        'provider': {'source': 'youtube-direct', 'youtubeVideoId': _video},
        ...extra,
      },
    ],
    'currentIndex': 1,
    'currentTime': 37.5,
  },
};

void main() {
  test(
    'posts exact position and recording without device-only entries',
    () async {
      final authority = CollectionAuthority();
      addTearDown(authority.updates.close);
      final transport = CollectionTransport(
        (_, _) => const ApiResponse(200, {}),
      );
      final snapshot = QueueSnapshot(
        entries: [_localOnly, _youtube],
        effectiveOrder: ['yt-occurrence', 'local-occurrence'],
        currentEntryId: _youtube.entryId,
        fence: collectionFence,
        position: const Duration(milliseconds: 37500),
        playingIntent: true,
        shuffle: true,
      );
      final service = DevicePlaybackResume(
        authority: authority,
        fence: collectionFence,
        playback: CollectionPlayback(snapshot),
        transport: transport,
        deviceId: _device,
      );
      addTearDown(service.close);
      await service.offer(snapshot);
      final request = transport.requests.single;
      expect(request.path, '/api/playback-state');
      expect(request.playbackDeviceId, _device);
      expect(request.body!['currentTime'], 37.5);
      expect(request.body!['currentIndex'], 0);
      final queue = request.body!['queue'] as List;
      expect(queue.single['id'], 'yt:$_video');
      expect(queue.single['mediaSource'], 'youtube-direct');
      expect(transport.fences.single, collectionFence);
    },
  );

  test(
    'explicit continuation restores the selected occurrence and position',
    () async {
      final authority = CollectionAuthority();
      addTearDown(authority.updates.close);
      final transport = CollectionTransport(
        (_, _) => ApiResponse(200, _remoteState()),
      );
      final playback = CollectionPlayback(
        QueueSnapshot(fence: collectionFence),
      );
      final service = DevicePlaybackResume(
        authority: authority,
        fence: collectionFence,
        playback: playback,
        transport: transport,
        deviceId: _device,
      );
      addTearDown(service.close);
      expect(playback.commands, isEmpty);
      await service.resumeFromOtherDevice();
      expect(transport.requests.single.path, '/api/playback-state/continue');
      final restore = playback.commands.single as RestoreQueue;
      expect(restore.resume, isTrue);
      expect(restore.snapshot.position, const Duration(milliseconds: 37500));
      expect(restore.snapshot.entries.length, 2);
      expect(
        restore.snapshot.currentEntryId,
        restore.snapshot.entries[1].entryId,
      );
      expect(
        restore.snapshot.entries.first.entryId,
        isNot(restore.snapshot.currentEntryId),
      );
      expect(
        (restore.snapshot.currentEntry!.track.ref as YoutubeTrackRef)
            .youtubeKind,
        YoutubeKind.regular,
      );
    },
  );

  test('posts measured loudness with nested album measurements', () async {
    final authority = CollectionAuthority();
    addTearDown(authority.updates.close);
    final transport = CollectionTransport(
      (_, _) => const ApiResponse(200, {}),
    );
    const entry = QueueEntry(
      entryId: 'measured-occurrence',
      track: Track(
        ref: YoutubeTrackRef(_video, youtubeKind: YoutubeKind.regular),
        title: 'Тихая песня',
        artist: 'Артист',
        album: 'Альбом',
        albumId: 'album-1',
        duration: Duration(minutes: 3),
        loudnessLufs: -22.5,
        truePeakDb: -3.2,
        albumLoudnessLufs: -20.1,
        albumTruePeakDb: -1.7,
      ),
      context: PlayContext(surface: PlaySurface.library),
    );
    final snapshot = QueueSnapshot(
      entries: [entry],
      effectiveOrder: [entry.entryId],
      currentEntryId: entry.entryId,
      fence: collectionFence,
      position: const Duration(seconds: 12),
      playingIntent: true,
    );
    final service = DevicePlaybackResume(
      authority: authority,
      fence: collectionFence,
      playback: CollectionPlayback(snapshot),
      transport: transport,
      deviceId: _device,
    );
    addTearDown(service.close);
    await service.offer(snapshot);
    final queue = transport.requests.single.body!['queue'] as List;
    final row = queue.single as Map<String, Object?>;
    expect(row['loudnessLufs'], -22.5);
    expect(row['truePeakDb'], -3.2);
    expect(row['albumLoudnessLufs'], -20.1);
    expect(row['albumTruePeakDb'], -1.7);
    final album = row['album'] as Map<String, Object?>;
    expect(album['albumLoudnessLufs'], -20.1);
    expect(album['albumTruePeakDb'], -1.7);
  });

  test('explicit continuation restores flattened loudness measurements', () async {
    final authority = CollectionAuthority();
    addTearDown(authority.updates.close);
    final transport = CollectionTransport(
      (_, _) => ApiResponse(
        200,
        _remoteState(
          extra: const {
            'loudnessLufs': -22.5,
            'truePeakDb': -3.2,
            'albumLoudnessLufs': -20.1,
            'albumTruePeakDb': -1.7,
            'album': {'id': 'album-1', 'title': 'Альбом'},
          },
        ),
      ),
    );
    final playback = CollectionPlayback(QueueSnapshot(fence: collectionFence));
    final service = DevicePlaybackResume(
      authority: authority,
      fence: collectionFence,
      playback: playback,
      transport: transport,
      deviceId: _device,
    );
    addTearDown(service.close);
    await service.resumeFromOtherDevice();
    final restore = playback.commands.single as RestoreQueue;
    final track = restore.snapshot.entries.first.track;
    expect(track.loudnessLufs, -22.5);
    expect(track.truePeakDb, -3.2);
    expect(track.albumLoudnessLufs, -20.1);
    expect(track.albumTruePeakDb, -1.7);
    expect(track.albumId, 'album-1');
  });

  test('an explicit seek bypasses same-track position throttling', () async {
    final authority = CollectionAuthority();
    addTearDown(authority.updates.close);
    final transport = CollectionTransport((_, _) => const ApiResponse(200, {}));
    QueueSnapshot at(int seconds) => QueueSnapshot(
      entries: [_youtube],
      effectiveOrder: [_youtube.entryId],
      currentEntryId: _youtube.entryId,
      fence: collectionFence,
      position: Duration(seconds: seconds),
      playingIntent: true,
    );
    final service = DevicePlaybackResume(
      authority: authority,
      fence: collectionFence,
      playback: CollectionPlayback(at(1)),
      transport: transport,
      deviceId: _device,
    );
    addTearDown(service.close);
    await service.offer(at(1));
    await service.offer(at(2));
    expect(transport.requests, hasLength(1));
    await service.offer(at(60), explicitSeek: true);
    expect(transport.requests.map((entry) => entry.body!['currentTime']), [
      1,
      60,
    ]);
  });

  test('unknown duration preserves the captured playback position', () async {
    final authority = CollectionAuthority();
    addTearDown(authority.updates.close);
    final transport = CollectionTransport(
      (_, _) => ApiResponse(200, _remoteState(duration: 0)),
    );
    final playback = CollectionPlayback(QueueSnapshot(fence: collectionFence));
    final service = DevicePlaybackResume(
      authority: authority,
      fence: collectionFence,
      playback: playback,
      transport: transport,
      deviceId: _device,
    );
    addTearDown(service.close);
    await service.resumeFromOtherDevice();
    final restore = playback.commands.single as RestoreQueue;
    expect(restore.snapshot.position, const Duration(milliseconds: 37500));
    expect(restore.snapshot.duration, isNull);
  });

  test('a pending handoff does not replace a locally changed queue', () async {
    final authority = CollectionAuthority();
    addTearDown(authority.updates.close);
    final response = Completer<ApiResponse>();
    final transport = CollectionTransport((_, _) => response.future);
    final playback = CollectionPlayback(QueueSnapshot(fence: collectionFence));
    final service = DevicePlaybackResume(
      authority: authority,
      fence: collectionFence,
      playback: playback,
      transport: transport,
      deviceId: _device,
    );
    addTearDown(service.close);
    final pending = service.resumeFromOtherDevice();
    final expectation = expectLater(pending, throwsA(anything));
    playback.value = QueueSnapshot(fence: collectionFence, lineage: 1);
    response.complete(ApiResponse(200, _remoteState()));
    await expectation;
    expect(playback.commands, isEmpty);
  });
}

import 'dart:async';

import '../core/mapping/track_mapping.dart';
import '../core/model/app_failure.dart';
import '../core/model/owner_key.dart';
import '../core/model/track.dart';
import '../core/model/track_ref.dart';
import '../core/network/api_transport.dart';
import '../core/session/session_authority.dart';
import 'playback_controller.dart';
import 'resolved_media.dart';

/// Sends bounded portable playback checkpoints and accepts an explicit handoff.
final class DevicePlaybackResume {
  DevicePlaybackResume({
    required this.authority,
    required this.fence,
    required this.playback,
    required this.transport,
    required this.deviceId,
  });

  final SessionAuthority authority;
  final SessionFence fence;
  final PlaybackController playback;
  final ApiTransport transport;
  final String deviceId;
  final _cancel = MediaCancellation();
  final _clock = Stopwatch()..start();
  Duration? _lastOffered;
  String? _lastEntryId;
  bool? _lastPlaying;
  Map<String, Object?>? _pending;
  Future<void>? _writing;
  bool _closed = false;

  bool get _current => !_closed && authority.isCurrent(fence);

  /// Coalesces position updates independently of durable local checkpointing.
  Future<void> offer(QueueSnapshot snapshot, {bool explicitSeek = false}) {
    if (!_current || snapshot.fence != fence) return Future.value();
    if (_lastOffered == null && !snapshot.playingIntent && !explicitSeek) {
      return Future.value();
    }
    final current = snapshot.currentEntry;
    if (current == null) return Future.value();
    final now = _clock.elapsed;
    final lastOffered = _lastOffered;
    if (!explicitSeek &&
        lastOffered != null &&
        _lastEntryId == current.entryId &&
        _lastPlaying == snapshot.playingIntent &&
        now - lastOffered < const Duration(seconds: 20)) {
      return Future.value();
    }
    final payload = _encode(snapshot, current);
    if (payload == null) return Future.value();
    _lastOffered = now;
    _lastEntryId = current.entryId;
    _lastPlaying = snapshot.playingIntent;
    _pending = payload;
    return _writing ??= _drain().whenComplete(() => _writing = null);
  }

  Future<void> _drain() async {
    while (_current && _pending != null) {
      final body = _pending!;
      _pending = null;
      try {
        await transport.send(
          ApiRequest(
            origin: fence.owner.serverOrigin,
            method: ApiMethod.post,
            path: '/api/playback-state',
            body: body,
            playbackDeviceId: deviceId,
            cancellation: _cancel,
          ),
          fence: fence,
        );
      } on Object {
        // Remote checkpoints are opportunistic, including on older servers.
      }
    }
  }

  /// Requests the latest other-device snapshot only after the user chooses it.
  Future<bool> resumeFromOtherDevice() async {
    if (!_current) throw _changed;
    final before = playback.snapshot;
    var localAction = false;
    final events = playback.events.listen((event) {
      if (event.kind == PlaybackEventKind.seek ||
          event.kind == PlaybackEventKind.transition ||
          event.snapshot.playingIntent != before.playingIntent) {
        localAction = true;
      }
    });
    final ApiResponse response;
    try {
      response = await transport.send(
        ApiRequest(
          origin: fence.owner.serverOrigin,
          method: ApiMethod.get,
          path: '/api/playback-state/continue',
          playbackDeviceId: deviceId,
          cancellation: _cancel,
        ),
        fence: fence,
      );
    } on AppFailure catch (failure) {
      if (failure.statusCode == 404 && _current) return false;
      rethrow;
    } finally {
      await events.cancel();
    }
    final live = playback.snapshot;
    if (!_current ||
        localAction ||
        live.lineage != before.lineage ||
        live.generation != before.generation ||
        live.currentEntryId != before.currentEntryId) {
      throw _changed;
    }
    if (response.data == null) return false;
    final restored = _decode(response.data, live);
    if (restored == null) return false;
    await playback.dispatch(
      RestoreQueue(
        restored,
        fence: fence,
        expectedLineage: before.lineage,
        resume: true,
      ),
    );
    return true;
  }

  QueueSnapshot? _decode(Object? data, QueueSnapshot live) {
    final state = data is Map ? data['state'] : null;
    if (state is! Map || state['playbackType'] != 'track') return null;
    final queue = state['queue'];
    final index = state['currentIndex'];
    final time = state['currentTime'];
    if (queue is! List ||
        queue.length > 100 ||
        index is! int ||
        index < 0 ||
        index >= queue.length ||
        time is! num ||
        !time.isFinite ||
        time < 0 ||
        time > 86400) {
      return null;
    }
    final current = queue[index];
    if (current is! Map || current['id'] != state['trackId']) return null;
    final entries = <Track>[];
    var selected = -1;
    for (final (i, row) in queue.indexed) {
      final track = _decodeTrack(row);
      if (track == null) continue;
      if (i == index) selected = entries.length;
      entries.add(track);
    }
    if (selected < 0) return null;
    final restored = playback.createEntries(
      entries,
      const PlayContext(surface: PlaySurface.library),
    );
    final knownDuration = entries[selected].duration;
    final trackDuration = knownDuration != null && knownDuration > Duration.zero
        ? knownDuration
        : null;
    final position = Duration(microseconds: (time * 1000000).round());
    return QueueSnapshot(
      fence: fence,
      entries: restored,
      effectiveOrder: restored.map((entry) => entry.entryId),
      currentEntryId: restored[selected].entryId,
      position: trackDuration != null && position > trackDuration
          ? trackDuration
          : position,
      duration: trackDuration,
      shuffle: state['isShuffle'] == true,
      repeat: live.repeat,
      volume: live.volume,
    );
  }

  Future<void> close() async {
    if (_closed) return;
    _closed = true;
    _pending = null;
    _cancel.cancel();
    await _writing;
  }

  static const _changed = AppFailure(
    code: 'playback_resume_changed',
    message: 'Очередь изменилась. Повторите перенос прослушивания.',
  );
}

Map<String, Object?>? _encode(QueueSnapshot snapshot, QueueEntry current) {
  final currentIndex = snapshot.effectiveOrder.indexOf(current.entryId);
  if (currentIndex < 0) return null;
  final start = currentIndex > 10 ? currentIndex - 10 : 0;
  final byId = {for (final entry in snapshot.entries) entry.entryId: entry};
  final queue = <Map<String, Object?>>[];
  var selected = -1;
  for (final id in snapshot.effectiveOrder.skip(start).take(100)) {
    final row = _encodeEntry(byId[id]);
    if (row == null) continue;
    if (id == current.entryId) selected = queue.length;
    queue.add(row);
  }
  if (selected < 0) return null;
  return {
    'playbackType': 'track',
    'trackId': queue[selected]['id'],
    'queue': queue,
    'currentIndex': selected,
    'currentTime': snapshot.position.inMicroseconds / 1000000,
    'isPlaying': snapshot.playing,
    'isShuffle': snapshot.shuffle,
  };
}

Map<String, Object?>? _encodeEntry(QueueEntry? entry) {
  if (entry == null || entry.context.fromDownloads || !entry.track.playable) {
    return null;
  }
  final track = entry.track;
  final (source, id, extra) = switch (track.ref) {
    LibraryTrackRef(:final libraryId) => (
      'library',
      libraryId,
      <String, Object?>{},
    ),
    YoutubeTrackRef(:final videoId, :final youtubeKind) => (
      youtubeKind == YoutubeKind.regular ? 'youtube-direct' : 'youtube',
      'yt:$videoId',
      {'youtubeVideoId': videoId},
    ),
    NativeTrackRef(:final recording) => (
      recording.provider.name,
      recording.identityKey,
      {'providerTrackId': recording.id},
    ),
    UnavailableTrackRef() => ('', '', <String, Object?>{}),
  };
  if (source.isEmpty) return null;
  if (track.ref case YoutubeTrackRef(:final videoId)) {
    if (!RegExp(r'^[A-Za-z0-9_-]{11}$').hasMatch(videoId)) return null;
  }
  final reference = track.ref;
  final recording = reference is NativeTrackRef ? reference.recording : null;
  return {
    'itemType': 'track',
    'id': id,
    'title': recording?.title ?? track.title,
    'duration':
        recording?.durationSeconds ??
        (track.duration?.inMicroseconds ?? 0) / 1000000,
    if (track.loudnessLufs != null) 'loudnessLufs': track.loudnessLufs,
    if (track.truePeakDb != null) 'truePeakDb': track.truePeakDb,
    if (track.albumLoudnessLufs != null)
      'albumLoudnessLufs': track.albumLoudnessLufs,
    if (track.albumTruePeakDb != null)
      'albumTruePeakDb': track.albumTruePeakDb,
    'mediaSource': source,
    'streamSource': source,
    'provider': {'source': source, ...extra},
    ...extra,
    'artist': {
      'id': track.artistId ?? '',
      'name': recording?.artists.join(', ') ?? track.artist,
    },
    if (track.album case final album?)
      'album': {
        'id': track.albumId ?? '',
        'title': album,
        if (track.albumLoudnessLufs != null)
          'albumLoudnessLufs': track.albumLoudnessLufs,
        if (track.albumTruePeakDb != null)
          'albumTruePeakDb': track.albumTruePeakDb,
      },
    if (recording != null) 'musicSourceRecording': recording.toJson(),
  };
}

Track? _decodeTrack(Object? value) {
  if (value is! Map ||
      value['itemType'] != 'track' ||
      value['playbackSourcePolicy'] == 'device-only') {
    return null;
  }
  const fields = TrackFields('playback-state/continue');
  try {
    final row = fields.object(value, 'queue');
    final artist = row['artist'] == null
        ? const <String, Object?>{}
        : fields.object(row['artist'], 'artist');
    final album = row['album'] == null
        ? const <String, Object?>{}
        : fields.object(row['album'], 'album');
    // Canonical native records encode provider/streamSource in stored state.
    // The regular catalog mapper additionally expects the top-level source.
    final source = row['mediaSource'];
    final isNative = source == 'vk' || source == 'yandex';
    final recording = isNative
        ? fields.recording(row['musicSourceRecording'])
        : null;
    final track = fields.buildTrack(
      {...row, if (isNative) 'source': source},
      title: fields.string(row['title'], 'title', nonempty: true),
      artist:
          recording?.artists.join(', ') ??
          fields.optionalString(artist['name'], 'artist.name') ??
          '',
      artistId: fields.optionalString(artist['id'], 'artist.id'),
      album: fields.optionalString(album['title'], 'album.title'),
      albumId: fields.optionalString(album['id'], 'album.id'),
      albumLoudnessLufs: fields.number(
        album['albumLoudnessLufs'] ?? row['albumLoudnessLufs'],
        'album.albumLoudnessLufs',
      ),
      albumTruePeakDb: fields.number(
        album['albumTruePeakDb'] ?? row['albumTruePeakDb'],
        'album.albumTruePeakDb',
      ),
    );
    return track.playable ? track : null;
  } on MappingFailure {
    return null;
  }
}

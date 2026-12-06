import 'dart:async';

import 'package:audio_session/audio_session.dart';
import 'package:flutter/foundation.dart';
import 'package:just_audio/just_audio.dart';

import '../core/model/app_failure.dart';
import '../core/network/request_cancellation.dart';
import 'media_gateway.dart';
import 'playback_controller.dart';
import 'resolved_media.dart';

/// Plays draft audio outside the music queue and releases its private media
/// capability on completion, cancellation or loss of the original session.
Future<void> playTrackAudioDraft({
  required ResolvedMedia media,
  required MediaGateway gateway,
  required PlaybackController playback,
  required MediaCancellation cancellation,
  required void Function(Duration) onPosition,
  @visibleForTesting AudioPlayer Function()? createPlayer,
}) async {
  if (media.purpose != ResolvePurpose.preview) throw invalidMedia;
  final authority = gateway.authority;
  final fence = media.fence;
  final ownerEvents = authority.changes.listen((_) {
    if (!authority.isCurrent(fence)) cancellation.cancel();
  });
  MediaHandle? handle;
  AudioPlayer? player;
  StreamSubscription<QueueSnapshot>? queueEvents;
  StreamSubscription<AudioInterruptionEvent>? focusEvents;
  StreamSubscription<void>? noisyEvents;
  StreamSubscription<PlayerException>? errors;
  StreamSubscription<Duration>? positions;
  AudioSession? activeSession;
  try {
    cancellation.check();
    final initial = playback.snapshot;
    if (initial.playingIntent || initial.audible) {
      if (initial.fence != fence) throw mediaCancelled;
      await playback.dispatch(const Pause());
    }
    bool queueTookOver(QueueSnapshot state) =>
        state.playingIntent ||
        state.audible ||
        state.generation != initial.generation ||
        state.lineage != initial.lineage;
    queueEvents = playback.snapshots.listen((state) {
      if (queueTookOver(state)) cancellation.cancel();
    });
    if (queueTookOver(playback.snapshot)) cancellation.cancel();
    cancellation.check();

    final opened = handle = await gateway.open(media, fence);
    cancellation.check();
    final decoder = player =
        createPlayer?.call() ??
        AudioPlayer(
          handleInterruptions: false,
          handleAudioSessionActivation: false,
          useProxyForRequestHeaders: false,
        );
    await cancellation.run(
      () => decoder
          .setUrl(opened.uri.toString())
          .timeout(const Duration(seconds: 30)),
    );
    await authority.assertCurrent(fence);
    cancellation.check();

    final session = await AudioSession.instance;
    cancellation.check();
    focusEvents = session.interruptionEventStream.listen((event) {
      if (event.begin) cancellation.cancel();
    });
    noisyEvents = session.becomingNoisyEventStream.listen(
      (_) => cancellation.cancel(),
    );
    activeSession = session;
    if (!await session.setActive(true)) {
      throw const AppFailure(
        code: 'preview_audio_focus',
        message: 'Не удалось получить доступ к аудиовыходу.',
      );
    }
    cancellation.check();
    final failure = Completer<void>();
    errors = decoder.errorStream.listen((error) {
      if (!failure.isCompleted) failure.completeError(error);
    });
    positions = decoder.positionStream.listen(onPosition);
    await cancellation.run(
      () => Future.any<void>([decoder.play(), failure.future]),
    );
  } catch (_) {
    cancellation.check();
    final failure = handle?.failure;
    if (failure != null) throw failure;
    rethrow;
  } finally {
    await handle?.revoke();
    try {
      await Future.wait<void>([
        if (player != null) player.dispose(),
        ownerEvents.cancel(),
        if (queueEvents != null) queueEvents.cancel(),
        if (focusEvents != null) focusEvents.cancel(),
        if (noisyEvents != null) noisyEvents.cancel(),
        if (errors != null) errors.cancel(),
        if (positions != null) positions.cancel(),
      ]);
    } finally {
      final current = playback.snapshot;
      if (activeSession != null && !current.playingIntent && !current.audible) {
        await activeSession.setActive(false);
      }
    }
  }
}

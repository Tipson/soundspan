import '../core/model/app_failure.dart';
import '../core/model/owner_key.dart';
import '../core/model/track_ref.dart';
import '../downloads/protected_media_fetcher.dart';
import 'playback_resolver.dart';
import 'resolved_media.dart';

/// Warms the server's exact-recording cache without creating a native source.
final class ProtectedAudioWarmup {
  const ProtectedAudioWarmup({
    required this.resolver,
    required this.fetcher,
    required this.requireNetwork,
    this.revalidateNetwork,
  });
  static const int maxWarmBytes = 65536;

  final PlaybackResolver resolver;
  final ProtectedMediaFetcher fetcher;
  final void Function() requireNetwork;
  final Future<void> Function()? revalidateNetwork;
  Future<void> warm(
    TrackRef ref,
    SessionFence fence,
    MediaCancellation cancellation,
  ) async {
    Future<void> check() async {
      cancellation.check();
      requireNetwork();
      await revalidateNetwork?.call();
      cancellation.check();
      requireNetwork();
    }

    await check();
    final media = await resolver.resolve(
      ref,
      ResolvePurpose.preload,
      fence,
      cancellation: cancellation,
    );
    await check();
    cancellation.preloadPhase = 'prefix';
    final response = await fetcher.open(
      media,
      fence,
      range: ByteRange(start: 0, end: maxWarmBytes - 1),
      cancellation: cancellation,
      admitRequest: check,
    );
    try {
      await check();
      // Servers may ignore Range and return a full 200 body. Never drain it.
      if (response.statusCode == 200) return;
      if (response.statusCode != 206) {
        throw AppFailure(
          code: 'prefix_http', message: 'Не удалось подготовить аудио.',
          statusCode: response.statusCode,
        );
      }
      var bytes = 0;
      await for (final chunk in response.body) {
        await check();
        if (chunk.isEmpty) continue;
        final remaining = maxWarmBytes - bytes;
        if (remaining <= 0) break;
        bytes += chunk.length <= remaining ? chunk.length : remaining;
        if (bytes >= maxWarmBytes) break;
      }
      if (bytes == 0) {
        throw const AppFailure(code: 'invalid_prefix', message: 'Пустое аудио.');
      }
    } finally {
      await response.close();
    }
  }
}

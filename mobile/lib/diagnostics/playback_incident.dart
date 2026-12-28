import '../core/model/app_failure.dart';
import '../core/model/track_ref.dart';
import '../downloads/download_network_rules.dart';

/// Re-project even locally persisted payloads. Never include a message, URL,
/// account, library path, SSID or a native provider's owner-scoped ID.
final class PlaybackIncident {
  PlaybackIncident._(Map<String, Object> values)
    : fields = Map.unmodifiable(values);
  final Map<String, Object> fields;
  static const _codes = {
    'http_error',
    'media_restricted',
    'media_network_error',
    'media_idle_timeout',
    'network_unavailable',
    'network_timeout',
    'tls_failed',
    'playback_admission_timeout',
    'playback_prepare_timeout',
    'playback_start_timeout',
    'background_playback_unavailable',
    'playback_failed',
    'wave_request_timeout',
    'wave_request_failed',
    'unauthorized',
    'invalid_media',
    'unknown',
  };
  static const _sources = {
    'ytmusic',
    'youtube',
    'vk',
    'yandex',
    'library',
    'wave',
    'unknown',
  };
  static final _id = RegExp(r'^[A-Za-z0-9_-]{11}$');

  static PlaybackIncident? capture(
    AppFailure failure,
    DeviceNetworkState? route, {
    TrackRef? track,
    bool wave = false,
  }) {
    if (const {
      'media_cancelled',
      'network_cancelled',
      'cancelled',
      'session_revoked',
    }.contains(failure.code)) {
      return null;
    }
    final source = wave
        ? 'wave'
        : switch (track) {
            YoutubeTrackRef(:final youtubeKind) =>
              youtubeKind == YoutubeKind.music ? 'ytmusic' : 'youtube',
            NativeTrackRef(:final recording) => recording.provider.name,
            LibraryTrackRef() => 'library',
            _ => 'unknown',
          };
    final network = switch (route) {
      null => 'unknown',
      DeviceNetworkState(connected: false) => 'offline',
      DeviceNetworkState(wifi: true) => 'wifi',
      DeviceNetworkState(wifi: false) => 'other',
      _ => 'unknown',
    };
    return tryParse(<String, Object>{
      'network': network,
      'source': _sources.contains(source) ? source : 'unknown',
      'errorCode': _codes.contains(failure.code) ? failure.code : 'unknown',
      if (!wave && track is YoutubeTrackRef && _id.hasMatch(track.videoId))
        'videoId': track.videoId,
      if (failure.statusCode case final int status
          when status >= 400 && status <= 599)
        'httpStatus': status,
      if (failure.recoveryAttempts case final int attempts)
        'recoveryAttempts': attempts,
    });
  }

  static PlaybackIncident? tryParse(Object? raw) {
    if (raw is! Map ||
        !_codes.contains(raw['errorCode']) ||
        !_sources.contains(raw['source']) ||
        !const {'wifi', 'other', 'offline', 'unknown'}.contains(raw['network'])) {
      return null;
    }
    final id = raw['videoId'],
        status = raw['httpStatus'],
        retries = raw['recoveryAttempts'];
    if (id != null &&
        (id is! String ||
            !_id.hasMatch(id) ||
            !const {'ytmusic', 'youtube'}.contains(raw['source']))) {
      return null;
    }
    if (status != null && (status is! int || status < 400 || status > 599)) {
      return null;
    }
    if (retries != null && (retries is! int || retries < 0 || retries > 1)) {
      return null;
    }
    return PlaybackIncident._({
      for (final key in const [
        'source',
        'network',
        'errorCode',
        'videoId',
        'httpStatus',
        'recoveryAttempts',
      ])
        if (raw[key] != null) key: raw[key] as Object,
    });
  }
}

import 'dart:typed_data';

import '../core/model/app_failure.dart';
import '../core/model/owner_key.dart';
import '../core/model/track_ref.dart';
import '../core/network/api_transport.dart';
import '../core/network/redirect_policy.dart';
import '../core/network/request_cancellation.dart';
import '../core/session/session_authority.dart';
import 'resolved_media.dart';
import 'track_audio_versions.dart';

export 'track_audio_versions.dart' show TrackAudioTarget;

/// Immutable IDs for the draft and published alternate audio for a track.
final class TrackAudioAdminState {
  const TrackAudioAdminState({
    required this.draftId,
    required this.publishedId,
  });

  final String? draftId;
  final String? publishedId;

  factory TrackAudioAdminState._fromJson(Object? data) {
    if (data is! Map ||
        !data.containsKey('draftId') ||
        !data.containsKey('publishedId')) {
      throw _invalidState;
    }
    return TrackAudioAdminState(
      draftId: _readVersionId(data['draftId']),
      publishedId: _readVersionId(data['publishedId']),
    );
  }

  static String? _readVersionId(Object? value) {
    if (value == null) return null;
    if (value is String &&
        RedirectPolicy.audioVersionIdPattern.hasMatch(value)) {
      return value;
    }
    throw _invalidState;
  }

  static const _invalidState = AppFailure(
    code: 'invalid_track_audio_state',
    message: 'Некорректный ответ сервера о версиях аудио',
  );
}

/// One Sefon candidate that can be staged as an administrator draft.
final class SefonTrackCandidate {
  const SefonTrackCandidate({
    required this.title,
    required this.artist,
    required this.url,
    this.duration,
  });

  final String title;
  final String artist;
  final String url;
  final Duration? duration;

  factory SefonTrackCandidate._fromJson(Object? data) {
    if (data case {
      'title': final String title,
      'artist': final String artist,
      'url': final String url,
      'duration': final duration,
    }) {
      final page = Uri.tryParse(url);
      if (title.trim().isNotEmpty &&
          artist.trim().isNotEmpty &&
          url.length <= 512 &&
          page != null &&
          page.scheme == 'https' &&
          page.host == 'sefon.pro' &&
          page.port == 443 &&
          page.userInfo.isEmpty &&
          page.path.startsWith('/mp3/') &&
          (duration == null ||
              duration is num && duration.isFinite && duration > 0)) {
        return SefonTrackCandidate(
          title: title,
          artist: artist,
          url: url,
          duration: duration is num
              ? Duration(
                  milliseconds: (duration * Duration.millisecondsPerSecond)
                      .round(),
                )
              : null,
        );
      }
    }
    throw _invalidSefonSearch;
  }
}

const _invalidSefonSearch = AppFailure(
  code: 'invalid_sefon_search',
  message: 'Некорректный ответ поиска Sefon',
);

/// Manages alternate audio for exact tracks using the server's administrator role.
final class TrackAudioAdmin {
  const TrackAudioAdmin({required this.transport, required this.authority});

  final ApiTransport transport;
  final SessionAuthority authority;

  static const maxUploadBytes = ApiRequest.maxTrackAudioDraftBytes;

  /// Whether this recording has a duration accepted by the import endpoint.
  static bool canImportSefon(Duration? duration) =>
      duration != null &&
      duration >= const Duration(milliseconds: 1) &&
      duration <= const Duration(hours: 1);

  Future<TrackAudioAdminState> read(
    TrackAudioTarget target,
    SessionFence fence, {
    RequestCancellation? cancellation,
  }) => _send(
    ApiRequest(
      origin: fence.owner.serverOrigin,
      method: ApiMethod.get,
      path: '${target.apiPath}/manage',
      cancellation: cancellation,
    ),
    fence,
  );

  /// Stages a bounded MP3 draft. The server validates its audio contents.
  Future<TrackAudioAdminState> upload(
    TrackAudioTarget target,
    SessionFence fence,
    Uint8List bytes, {
    RequestCancellation? cancellation,
  }) async => _send(
    ApiRequest(
      origin: fence.owner.serverOrigin,
      method: ApiMethod.put,
      path: '${target.apiPath}/draft',
      trackAudioDraftBody: bytes,
      cancellation: cancellation,
    ),
    fence,
  );

  /// Finds Sefon candidates for the selected catalog recording.
  Future<List<SefonTrackCandidate>> searchSefon(
    TrackAudioTarget target,
    SessionFence fence, {
    required String title,
    required String artist,
    required Duration duration,
    RequestCancellation? cancellation,
  }) async {
    final response = await _request(
      ApiRequest(
        origin: fence.owner.serverOrigin,
        method: ApiMethod.get,
        path: '${target.apiPath}/candidates/sefon',
        query: {
          'title': title,
          'artist': artist,
          'duration': (duration.inMilliseconds / Duration.millisecondsPerSecond)
              .toString(),
        },
        cancellation: cancellation,
      ),
      fence,
    );
    if (response.data case {'candidates': final List candidates}) {
      return List.unmodifiable(candidates.map(SefonTrackCandidate._fromJson));
    }
    throw _invalidSefonSearch;
  }

  /// Stages a Sefon track page on the server without publishing the draft.
  Future<TrackAudioAdminState> importSefon(
    TrackAudioTarget target,
    SessionFence fence, {
    required String url,
    required Duration duration,
    required String? expectedDraftId,
    RequestCancellation? cancellation,
  }) async => _send(
    ApiRequest(
      origin: fence.owner.serverOrigin,
      method: ApiMethod.post,
      path: '${target.apiPath}/draft/sefon',
      body: {
        'url': url.trim(),
        'duration': duration.inMilliseconds / Duration.millisecondsPerSecond,
        'expectedDraftId': expectedDraftId == null
            ? null
            : _versionId(expectedDraftId),
      },
      cancellation: cancellation,
    ),
    fence,
  );

  /// Builds immutable preview media for the authenticated loopback gateway.
  ResolvedMedia draftMedia(TrackRef ref, SessionFence fence, String draftId) {
    final id = _versionId(draftId);
    final media = ResolvedMedia(
      ref: ref,
      purpose: ResolvePurpose.playback,
      fence: fence,
      uri: fence.owner.serverOrigin.resolve(
        '/api/track-audio/versions/$id/stream',
      ),
      draftAudioVersionId: id,
    );
    RedirectPolicy.validate(media.uri, media);
    return media;
  }

  /// Publishes only the draft ID the administrator selected.
  Future<TrackAudioAdminState> publish(
    TrackAudioTarget target,
    SessionFence fence,
    String expectedVersionId, {
    RequestCancellation? cancellation,
  }) async => _send(
    ApiRequest(
      origin: fence.owner.serverOrigin,
      method: ApiMethod.post,
      path: '${target.apiPath}/publish',
      body: {'versionId': _versionId(expectedVersionId)},
      cancellation: cancellation,
    ),
    fence,
  );

  /// Withdraws only the publication ID the administrator selected.
  Future<TrackAudioAdminState> withdraw(
    TrackAudioTarget target,
    SessionFence fence,
    String expectedVersionId, {
    RequestCancellation? cancellation,
  }) async => _send(
    ApiRequest(
      origin: fence.owner.serverOrigin,
      method: ApiMethod.delete,
      path: '${target.apiPath}/published/${_versionId(expectedVersionId)}',
      cancellation: cancellation,
    ),
    fence,
  );

  Future<TrackAudioAdminState> _send(
    ApiRequest request,
    SessionFence fence,
  ) async =>
      TrackAudioAdminState._fromJson((await _request(request, fence)).data);

  Future<ApiResponse> _request(ApiRequest request, SessionFence fence) async {
    await authority.assertCurrent(fence);
    request.cancellation?.check();
    final response = await transport.send(request, fence: fence);
    await authority.assertCurrent(fence);
    request.cancellation?.check();
    response.requireSuccess();
    return response;
  }

  static String _versionId(String id) {
    if (!RedirectPolicy.audioVersionIdPattern.hasMatch(id)) {
      throw const AppFailure(
        code: 'invalid_track_audio_version',
        message: 'Некорректная версия аудио',
      );
    }
    return id;
  }
}

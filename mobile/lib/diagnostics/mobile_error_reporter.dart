import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';

import '../core/model/app_failure.dart';
import '../core/model/owner_key.dart';
import '../core/network/api_transport.dart';
import '../core/network/request_cancellation.dart';
import '../core/session/session_authority.dart';
import '../core/storage/owner_store.dart';

import 'preload_failure.dart';
import 'playback_incident.dart';

enum MobileErrorKind {
  flutterError('flutter_error'),
  platformError('platform_error'),
  playbackFailure('playback_failure'),
  preloadFailure('preload_failure');

  const MobileErrorKind(this.wire);
  final String wire;
}

enum MobileErrorCode {
  flutterFramework('FLUTTER_FRAMEWORK'),
  platformRuntime('PLATFORM_RUNTIME'),
  playbackTerminal('PLAYBACK_TERMINAL'),
  preloadFailed('PRELOAD_FAILED');

  const MobileErrorCode(this.wire);
  final String wire;
}

enum MobileErrorStage {
  render('render'),
  runtime('runtime'),
  playback('playback');

  const MobileErrorStage(this.wire);
  final String wire;
}

final RegExp _uuidPattern = RegExp(
  r'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$',
);

bool _isValidKindCodePair(MobileErrorKind kind, MobileErrorCode code) =>
    switch (kind) {
      MobileErrorKind.flutterError => code == MobileErrorCode.flutterFramework,
      MobileErrorKind.platformError => code == MobileErrorCode.platformRuntime,
      MobileErrorKind.preloadFailure => code == MobileErrorCode.preloadFailed,
      MobileErrorKind.playbackFailure =>
        code == MobileErrorCode.playbackTerminal,
    };

/// Formats a timestamp in UTC with exactly 3 fractional digits (milliseconds).
String _formatUtcMillis(DateTime dt) => DateTime.fromMillisecondsSinceEpoch(
  dt.toUtc().millisecondsSinceEpoch,
  isUtc: true,
).toIso8601String();

/// Strictly allowlisted diagnostic payload; never accepts exception text, stacks, URLs, or tokens.
final class MobileErrorEvent {
  const MobileErrorEvent({
    required this.eventId,
    required this.kind,
    required this.code,
    required this.occurredAt,
    this.stage,
    this.preload,
    this.incident,
    this.appVersion,
  });

  final String eventId;
  final MobileErrorKind kind;
  final MobileErrorCode code;
  final DateTime occurredAt;
  final MobileErrorStage? stage;
  final PreloadFailure? preload;
  final PlaybackIncident? incident;
  final String? appVersion;
  static final _version = RegExp(
    r'^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){0,3}(?:\+(?:0|[1-9]\d{0,8}))?$',
  );

  Map<String, Object?> toWireJson() => <String, Object?>{
    'v': 1,
    'eventId': eventId,
    'kind': kind.wire,
    'code': code.wire,
    'occurredAt': _formatUtcMillis(occurredAt),
    if (stage != null) 'stage': stage!.wire,
    if (preload != null) 'preload': preload!.fields,
    if (incident != null) 'incident': incident!.fields,
    if (appVersion != null &&
        appVersion!.length <= 32 &&
        _version.hasMatch(appVersion!))
      'appVersion': appVersion,
  };

  /// Re-projects and validates an untrusted JSON map from storage.
  /// Returns null if any required field is invalid, unknown, or expired.
  static MobileErrorEvent? tryParse(
    Map<String, Object?> json, {
    DateTime? now,
    Duration? maxWindow,
  }) {
    if (json['v'] != 1) return null;

    final eventId = json['eventId'];
    if (eventId is! String || !_uuidPattern.hasMatch(eventId)) return null;

    final rawKind = json['kind'];
    MobileErrorKind? kind;
    for (final value in MobileErrorKind.values) {
      if (value.wire == rawKind) {
        kind = value;
        break;
      }
    }
    if (kind == null) return null;

    final rawCode = json['code'];
    MobileErrorCode? code;
    for (final value in MobileErrorCode.values) {
      if (value.wire == rawCode) {
        code = value;
        break;
      }
    }
    if (code == null) return null;
    if (!_isValidKindCodePair(kind, code)) return null;

    final rawStage = json['stage'];
    MobileErrorStage? stage;
    if (rawStage != null) {
      for (final value in MobileErrorStage.values) {
        if (value.wire == rawStage) {
          stage = value;
          break;
        }
      }
      if (stage == null) return null;
    }

    final incident = PlaybackIncident.tryParse(json['incident']);
    if (json.containsKey('incident') &&
        (incident == null ||
            kind != MobileErrorKind.playbackFailure ||
            stage != MobileErrorStage.playback)) {
      return null;
    }
    final preload = PreloadFailure.tryParse(json['preload']);
    if (kind == MobileErrorKind.preloadFailure
        ? preload == null || stage != MobileErrorStage.playback
        : json.containsKey('preload')) {
      return null;
    }
    final rawOccurredAt = json['occurredAt'];
    if (rawOccurredAt is! String) return null;
    final parsed = DateTime.tryParse(rawOccurredAt)?.toUtc();
    if (parsed == null) return null;

    if (now != null && maxWindow != null) {
      final cutoff = now.toUtc().subtract(maxWindow);
      if (parsed.isBefore(cutoff)) return null;
    }

    return MobileErrorEvent(
      eventId: eventId,
      kind: kind,
      code: code,
      occurredAt: DateTime.fromMillisecondsSinceEpoch(
        parsed.millisecondsSinceEpoch,
        isUtc: true,
      ),
      stage: stage,
      preload: preload,
      incident: incident,
      appVersion: json['appVersion'] is String
          ? json['appVersion'] as String
          : null,
    );
  }
}

final class _FlushCancellation implements RequestCancellation {
  bool _cancelled = false;
  final List<void Function()> _listeners = [];

  void cancel() {
    if (_cancelled) return;
    _cancelled = true;
    for (final listener in List<void Function()>.from(_listeners)) {
      listener();
    }
    _listeners.clear();
  }

  @override
  void check() {
    if (_cancelled) {
      throw const AppFailure(
        code: 'cancelled',
        message: 'Diagnostic flush cancelled',
      );
    }
  }

  @override
  void Function() listen(void Function() listener) {
    if (_cancelled) {
      listener();
      return () {};
    }
    _listeners.add(listener);
    return () => _listeners.remove(listener);
  }
}

/// Bounded in-memory ring + owner-scoped SQLite queue for opt-in mobile error diagnostics.
final class MobileErrorReporter {
  MobileErrorReporter({
    required this.origin,
    required this.authority,
    required this.store,
    required this.transport,
    required this.optIn,
    DateTime Function()? now,
    String Function()? nextEventId,
  }) : _now = now ?? (() => DateTime.now().toUtc()),
       _nextEventId = nextEventId ?? newDiagnosticId;

  static const namespace = 'mobile_error_diagnostics';
  static const prefsNamespace = 'mobile_error_diagnostics_prefs';
  static const optInKey = 'opt_in';

  /// Reads the owner-scoped diagnostics opt-in flag (defaults to false).
  static Future<bool> readOptIn(OwnerStore store, SessionFence fence) async {
    try {
      final rec = await store.transaction<Map<String, Object?>?>(
        fence,
        (tx) => tx.read(prefsNamespace, optInKey),
      );
      return rec?['enabled'] == true;
    } catch (_) {
      return false;
    }
  }

  /// Persists the owner-scoped diagnostics opt-in flag.
  static Future<void> writeOptIn(
    OwnerStore store,
    SessionFence fence,
    bool enabled,
  ) async {
    await store.transaction<void>(
      fence,
      (tx) => tx.write(prefsNamespace, optInKey, {'enabled': enabled}),
    );
  }

  static const endpointPath = '/api/client-diagnostics/mobile-error';
  static const maxQueuedEvents = 20;
  static const maxWindow = Duration(hours: 24);
  static const maxQueueBytes = 16 * 1024;
  static const maxConsecutiveFailures = 5;
  static const defaultFlushDelay = Duration(seconds: 2);

  final Uri origin;
  final SessionAuthority authority;
  final OwnerStore store;
  final ApiTransport transport;
  final bool Function() optIn;
  final DateTime Function() _now;
  final String Function() _nextEventId;

  final List<MobileErrorEvent> _ring = [];
  DateTime? _nextRetryAt;
  int _consecutiveFailures = 0;
  bool _flushing = false;
  bool _disposed = false;
  Timer? _flushTimer;
  _FlushCancellation? _activeCancellation;

  /// Records a strictly typed event into the bounded in-memory ring (no network or disk IO).
  void record({
    required MobileErrorKind kind,
    required MobileErrorCode code,
    MobileErrorStage? stage,
    PreloadFailure? preload,
    PlaybackIncident? incident,
  }) {
    if (_disposed || !optIn()) return;
    if (!_isValidKindCodePair(kind, code)) return;
    if (kind == MobileErrorKind.preloadFailure
        ? preload == null || stage != MobileErrorStage.playback
        : preload != null) {
      return;
    }
    final eventId = _nextEventId();
    if (!_uuidPattern.hasMatch(eventId)) return;
    final event = MobileErrorEvent(
      eventId: eventId,
      kind: kind,
      code: code,
      occurredAt: _now().toUtc(),
      appVersion: const String.fromEnvironment('SOUNDSPAN_APP_VERSION'),
      incident: incident,
      stage: stage,
      preload: preload,
    );
    if (_ring.length >= maxQueuedEvents) {
      _ring.removeAt(0);
    }
    _ring.add(event);
  }

  /// Schedules a single deferred flush under UI lifecycle.
  void scheduleFlush(SessionFence fence, [Duration delay = defaultFlushDelay]) {
    if (_disposed || !optIn() || !authority.isCurrent(fence)) return;
    _flushTimer?.cancel();
    _flushTimer = Timer(delay, () {
      _flushTimer = null;
      if (_disposed || !optIn() || !authority.isCurrent(fence)) return;
      unawaited(flush(fence).catchError((Object _) {}));
    });
  }

  /// Cancels scheduled/in-flight work and clears in-memory state.
  void clear() {
    _flushTimer?.cancel();
    _flushTimer = null;
    _activeCancellation?.cancel();
    _activeCancellation = null;
    _ring.clear();
    _nextRetryAt = null;
    _consecutiveFailures = 0;
  }

  /// Best-effort owner-scoped cleanup before logout/opt-out.
  /// Swallows fence-revocation errors so post-revoke calls never throw or touch other owners.
  Future<void> clearPersisted(SessionFence fence) async {
    clear();
    try {
      await store.transaction<void>(fence, (tx) async {
        final existing = await tx.list(namespace, limit: maxQueuedEvents + 10);
        for (final rec in existing) {
          await tx.remove(namespace, rec.key);
        }
      });
    } catch (_) {
      // Fence may already be revoked; ring and in-flight work are already cleared.
    }
  }

  void dispose() {
    _disposed = true;
    clear();
  }

  Duration _backoffDelay(Duration? retryAfter) {
    if (retryAfter != null) return retryAfter;
    final seconds = 60 * (1 << (_consecutiveFailures - 1).clamp(0, 4));
    return Duration(seconds: seconds);
  }

  /// Persists in-memory ring within owner quota, then sends validated queued events if allowed.
  Future<void> flush(SessionFence fence) async {
    if (_disposed || _flushing || !optIn() || !authority.isCurrent(fence)) {
      return;
    }
    final now = _now().toUtc();
    if (_nextRetryAt != null && now.isBefore(_nextRetryAt!)) return;

    _flushing = true;
    final cancellation = _FlushCancellation();
    _activeCancellation = cancellation;
    Duration? rescheduleDelay;
    try {
      final buffered = List<MobileErrorEvent>.from(_ring);
      _ring.clear();

      await store.transaction<void>(fence, (tx) async {
        final existing = await tx.list(namespace, limit: maxQueuedEvents + 10);
        final kept = <OwnerRecord>[];
        var usedBytes = 0;

        for (final rec in existing) {
          final validated = MobileErrorEvent.tryParse(
            rec.value,
            now: now,
            maxWindow: maxWindow,
          );
          if (validated == null) {
            await tx.remove(namespace, rec.key);
            continue;
          }
          kept.add(rec);
          usedBytes += utf8.encode(jsonEncode(validated.toWireJson())).length;
        }

        for (final event in buffered) {
          if (kept.length >= maxQueuedEvents) break;
          final payload = event.toWireJson();
          final size = utf8.encode(jsonEncode(payload)).length;
          if (usedBytes + size > maxQueueBytes) break;
          await tx.write(namespace, event.eventId, payload);
          kept.add(OwnerRecord(key: event.eventId, value: payload));
          usedBytes += size;
        }
      });

      if (_disposed || !authority.isCurrent(fence) || !optIn()) return;

      final queued = await store.transaction<List<OwnerRecord>>(
        fence,
        (tx) => tx.list(namespace, limit: maxQueuedEvents),
      );

      for (final rec in queued) {
        if (_disposed || !authority.isCurrent(fence) || !optIn()) return;
        cancellation.check();

        final validated = MobileErrorEvent.tryParse(
          rec.value,
          now: _now().toUtc(),
          maxWindow: maxWindow,
        );
        if (validated == null) {
          await store.transaction<void>(
            fence,
            (tx) => tx.remove(namespace, rec.key),
          );
          continue;
        }

        ApiResponse response;
        try {
          response = await transport.send(
            ApiRequest(
              origin: origin,
              method: ApiMethod.post,
              path: endpointPath,
              body: validated.toWireJson(),
              authenticated: true,
              cancellation: cancellation,
            ),
            fence: fence,
          );
        } catch (_) {
          // Transport / network error: keep event durably and back off with a bound.
          _consecutiveFailures++;
          if (_consecutiveFailures >= maxConsecutiveFailures) {
            await store.transaction<void>(
              fence,
              (tx) => tx.remove(namespace, rec.key),
            );
            _consecutiveFailures = 0;
          }
          final delay = _backoffDelay(null);
          _nextRetryAt = _now().toUtc().add(delay);
          rescheduleDelay = delay;
          return;
        }

        final status = response.statusCode;
        if (status >= 200 && status < 300) {
          _consecutiveFailures = 0;
          _nextRetryAt = null;
          await store.transaction<void>(
            fence,
            (tx) => tx.remove(namespace, rec.key),
          );
          continue;
        }
        if (status == 401 || status == 429 || status >= 500) {
          _consecutiveFailures++;
          if (_consecutiveFailures >= maxConsecutiveFailures && status == 401) {
            await store.transaction<void>(
              fence,
              (tx) => tx.remove(namespace, rec.key),
            );
            _consecutiveFailures = 0;
          }
          final delay = _backoffDelay(response.retryAfter);
          _nextRetryAt = _now().toUtc().add(delay);
          rescheduleDelay = delay;
          return;
        }
        // Permanent 4xx: remove event so it does not retry forever.
        _consecutiveFailures = 0;
        await store.transaction<void>(
          fence,
          (tx) => tx.remove(namespace, rec.key),
        );
      }
    } catch (_) {
      // Fence revocation, cancellation, or store failures must not escape into error handlers.
    } finally {
      if (identical(_activeCancellation, cancellation)) {
        _activeCancellation = null;
      }
      _flushing = false;
      if (!_disposed && optIn() && authority.isCurrent(fence)) {
        if (rescheduleDelay != null) {
          scheduleFlush(fence, rescheduleDelay);
        } else if (_ring.isNotEmpty) {
          scheduleFlush(fence);
        }
      }
    }
  }
}

/// Chains previous FlutterError / PlatformDispatcher handlers without swallowing them.
/// Synchronous errors in the reporter never prevent the previous handler from running.
void Function() installMobileErrorHandlers(
  MobileErrorReporter reporter, {
  void Function()? onRecorded,
}) {
  final prevFlutter = FlutterError.onError;
  final prevPlatform = PlatformDispatcher.instance.onError;

  FlutterError.onError = (FlutterErrorDetails details) {
    try {
      reporter.record(
        kind: MobileErrorKind.flutterError,
        code: MobileErrorCode.flutterFramework,
        stage: MobileErrorStage.render,
      );
      onRecorded?.call();
    } catch (_) {
      // Never block previous error handler.
    }
    prevFlutter?.call(details);
  };

  PlatformDispatcher.instance.onError = (Object error, StackTrace stack) {
    try {
      reporter.record(
        kind: MobileErrorKind.platformError,
        code: MobileErrorCode.platformRuntime,
        stage: MobileErrorStage.runtime,
      );
      onRecorded?.call();
    } catch (_) {
      // Never block previous error handler.
    }
    return prevPlatform?.call(error, stack) ?? false;
  };

  return () {
    FlutterError.onError = prevFlutter;
    PlatformDispatcher.instance.onError = prevPlatform;
  };
}

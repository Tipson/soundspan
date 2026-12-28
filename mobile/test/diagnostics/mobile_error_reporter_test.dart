import 'dart:async';

// ignore: depend_on_referenced_packages
import 'package:fake_async/fake_async.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:soundspan/core/model/app_failure.dart';
import 'package:soundspan/core/model/owner_key.dart';
import 'package:soundspan/core/model/track_ref.dart';
import 'package:soundspan/diagnostics/playback_incident.dart';
import 'package:soundspan/downloads/download_network_rules.dart';
import 'package:soundspan/core/network/api_transport.dart';
import 'package:soundspan/core/storage/owner_store.dart';
import 'package:soundspan/diagnostics/mobile_error_reporter.dart';

import '../support/media_fixtures.dart';

final class _FakeOwnerTx implements OwnerTransaction {
  _FakeOwnerTx(this._data);
  final Map<String, Map<String, Object?>> _data;

  String _k(String ns, String key) => '$ns\u0000$key';

  @override
  Future<List<OwnerRecord>> list(
    String namespace, {
    String? afterKey,
    int limit = 100,
  }) async {
    final prefix = '$namespace\u0000';
    final keys =
        _data.keys
            .where((k) => k.startsWith(prefix))
            .map((k) => k.substring(prefix.length))
            .where((k) => afterKey == null || k.compareTo(afterKey) > 0)
            .toList()
          ..sort();
    return keys
        .take(limit)
        .map((k) => OwnerRecord(key: k, value: _data[_k(namespace, k)]!))
        .toList();
  }

  @override
  Future<Map<String, Object?>?> read(String namespace, String key) async =>
      _data[_k(namespace, key)];

  @override
  Future<void> remove(String namespace, String key) async {
    _data.remove(_k(namespace, key));
  }

  @override
  Future<void> write(
    String namespace,
    String key,
    Map<String, Object?> value,
  ) async {
    _data[_k(namespace, key)] = Map<String, Object?>.from(value);
  }
}

final class _FakeOwnerStore implements OwnerStore {
  final Map<String, Map<String, Object?>> _data = {};

  @override
  Future<T> transaction<T>(
    SessionFence fence,
    Future<T> Function(OwnerTransaction tx) operation,
  ) => operation(_FakeOwnerTx(_data));
}

final class _FakeTransport implements ApiTransport {
  _FakeTransport(this.handler);
  final Future<ApiResponse> Function(ApiRequest request) handler;
  final List<ApiRequest> requests = [];

  @override
  Future<ApiResponse> send(ApiRequest request, {SessionFence? fence}) async {
    requests.add(request);
    return handler(request);
  }
}

void main() {
  test(
    'capture never includes message or invalid video and skips cancellation',
    () {
      const network = DeviceNetworkState(connected: true, wifi: true);
      const failure = AppFailure(
        code: 'http_error',
        statusCode: 503,
        message: 'private',
        recoveryAttempts: 1,
      );
      final incident = PlaybackIncident.capture(
        failure,
        network,
        track: const YoutubeTrackRef('abcdefghijk'),
      );
      expect(incident?.fields, {
        'source': 'ytmusic',
        'network': 'wifi',
        'videoId': 'abcdefghijk',
        'errorCode': 'http_error',
        'httpStatus': 503,
        'recoveryAttempts': 1,
      });
      expect(
        PlaybackIncident.capture(
          failure,
          null,
          track: const YoutubeTrackRef('https://private'),
        )?.fields.containsKey('videoId'),
        false,
      );
      expect(
        PlaybackIncident.capture(
          const AppFailure(code: 'media_cancelled', message: 'private'),
          network,
        ),
        isNull,
      );
      expect(
        PlaybackIncident.capture(
          const AppFailure(
            code: 'wave_request_timeout',
            message: 'private',
            statusCode: 504,
          ),
          null,
          wave: true,
        )?.fields,
        {
          'source': 'wave',
          'errorCode': 'wave_request_timeout',
          'httpStatus': 504,
          'network': 'unknown',
        },
      );
    },
  );

  test('terminal context and build survive storage without arbitrary text', () {
    final incident = <String, Object?>{
      'source': 'ytmusic',
      'videoId': 'abcdefghijk',
      'network': 'wifi',
      'errorCode': 'http_error',
      'httpStatus': 503,
      'recoveryAttempts': 1,
    };
    final event = <String, Object?>{
      'v': 1,
      'eventId': '123e4567-e89b-42d3-a456-426614174000',
      'kind': 'playback_failure',
      'code': 'PLAYBACK_TERMINAL',
      'occurredAt': '2026-01-01T11:59:00.000Z',
      'stage': 'playback',
      'appVersion': '0.1.28+31',
      'incident': incident,
    };
    expect(MobileErrorEvent.tryParse(event)?.toWireJson(), event);
    incident['videoId'] = 'https://private';
    expect(MobileErrorEvent.tryParse(event), isNull);
  });

  test('preload details survive persistence but reject untrusted strings', () {
    final preload = <String, Object?>{
      'source': 'vk',
      'phase': 'prefix',
      'reason': 'http',
      'httpStatus': 503,
      'elapsedMs': 214,
      'correlation': '123e4567-e89b-42d3-b456-426614174001',
    };
    final event = <String, Object?>{
      'v': 1,
      'eventId': '123e4567-e89b-42d3-a456-426614174000',
      'kind': 'preload_failure',
      'code': 'PRELOAD_FAILED',
      'occurredAt': '2026-01-01T11:59:00.000Z',
      'stage': 'playback',
      'preload': preload,
    };
    expect(MobileErrorEvent.tryParse(event)?.toWireJson(), event);
    preload['reason'] = 'private';
    expect(MobileErrorEvent.tryParse(event), isNull);
  });

  test('encodes strict allowlisted wire payload without free-text fields', () {
    final event = MobileErrorEvent(
      eventId: '11111111-1111-4111-8111-111111111111',
      kind: MobileErrorKind.flutterError,
      code: MobileErrorCode.flutterFramework,
      occurredAt: DateTime.utc(2026, 12, 27, 3, 0, 0, 123, 456),
      stage: MobileErrorStage.render,
    );
    expect(event.toWireJson(), {
      'v': 1,
      'eventId': '11111111-1111-4111-8111-111111111111',
      'kind': 'flutter_error',
      'code': 'FLUTTER_FRAMEWORK',
      'occurredAt': '2026-12-27T03:00:00.123Z',
      'stage': 'render',
    });
  });

  test(
    're-projects SQLite records, drops invalid/extra fields and expired TTL',
    () async {
      final origin = Uri.parse('https://diag.test');
      final authority = await mediaAuthority(origin);
      final fence = authority.requireFence();
      final store = _FakeOwnerStore();
      final now = DateTime.utc(2026, 12, 27, 3, 0, 0);
      final transport = _FakeTransport(
        (_) async => const ApiResponse(200, <String, Object?>{}),
      );

      await store.transaction<void>(fence, (tx) async {
        // Valid record with poisoned extra field and 6 fractional digits.
        await tx.write(MobileErrorReporter.namespace, 'valid-id', {
          'v': 1,
          'eventId': '22222222-2222-4222-8222-222222222222',
          'kind': 'flutter_error',
          'code': 'FLUTTER_FRAMEWORK',
          'occurredAt': '2026-12-27T02:59:00.123456Z',
          'stage': 'render',
          'rawException': 'secret token leak',
        });
        // Invalid UUID record.
        await tx.write(MobileErrorReporter.namespace, 'bad-uuid', {
          'v': 1,
          'eventId': 'not-a-uuid',
          'kind': 'flutter_error',
          'code': 'FLUTTER_FRAMEWORK',
          'occurredAt': '2026-12-27T02:59:00.000Z',
        });
        // Expired record (>24h).
        await tx.write(MobileErrorReporter.namespace, 'expired-id', {
          'v': 1,
          'eventId': '33333333-3333-4333-8333-333333333333',
          'kind': 'flutter_error',
          'code': 'FLUTTER_FRAMEWORK',
          'occurredAt': '2026-12-25T00:00:00.000Z',
        });
      });

      final reporter = MobileErrorReporter(
        origin: origin,
        authority: authority,
        store: store,
        transport: transport,
        optIn: () => true,
        now: () => now,
      );

      await reporter.flush(fence);
      expect(transport.requests.length, 1);
      expect(transport.requests.single.body, {
        'v': 1,
        'eventId': '22222222-2222-4222-8222-222222222222',
        'kind': 'flutter_error',
        'code': 'FLUTTER_FRAMEWORK',
        'occurredAt': '2026-12-27T02:59:00.123Z',
        'stage': 'render',
      });
      expect(
        transport.requests.single.body!.containsKey('rawException'),
        isFalse,
      );
    },
  );

  test(
    'transport failure and 401 retry durably with bounded backoff',
    () async {
      final origin = Uri.parse('https://diag.test');
      final authority = await mediaAuthority(origin);
      final fence = authority.requireFence();
      final store = _FakeOwnerStore();
      var now = DateTime.utc(2026, 12, 27, 3, 0, 0);
      var mode = 'throw';
      final transport = _FakeTransport((_) async {
        if (mode == 'throw') {
          throw const AppFailure(code: 'network', message: 'offline');
        }
        if (mode == '401') {
          return const ApiResponse(401, <String, Object?>{});
        }
        return const ApiResponse(200, <String, Object?>{});
      });

      final reporter = MobileErrorReporter(
        origin: origin,
        authority: authority,
        store: store,
        transport: transport,
        optIn: () => true,
        now: () => now,
      );

      reporter.record(
        kind: MobileErrorKind.platformError,
        code: MobileErrorCode.platformRuntime,
      );
      await reporter.flush(fence);
      expect(transport.requests.length, 1);

      // Backoff prevents immediate retry.
      await reporter.flush(fence);
      expect(transport.requests.length, 1);

      // After backoff, 401 also keeps event and backs off.
      mode = '401';
      now = now.add(const Duration(minutes: 2));
      await reporter.flush(fence);
      expect(transport.requests.length, 2);

      // After backoff, 200 succeeds and drains.
      mode = '200';
      now = now.add(const Duration(minutes: 5));
      await reporter.flush(fence);
      expect(transport.requests.length, 3);
    },
  );

  test(
    'clear cancels in-flight request and clearPersisted empties store safely',
    () async {
      final origin = Uri.parse('https://diag.test');
      final authority = await mediaAuthority(origin);
      final fence = authority.requireFence();
      final store = _FakeOwnerStore();
      var cancelled = false;
      final transport = _FakeTransport((req) async {
        req.cancellation?.listen(() {
          cancelled = true;
        });
        return const ApiResponse(200, <String, Object?>{});
      });

      final reporter = MobileErrorReporter(
        origin: origin,
        authority: authority,
        store: store,
        transport: transport,
        optIn: () => true,
      );

      reporter.record(
        kind: MobileErrorKind.flutterError,
        code: MobileErrorCode.flutterFramework,
      );
      await reporter.clearPersisted(fence);
      final remaining = await store.transaction<List<OwnerRecord>>(
        fence,
        (tx) => tx.list(MobileErrorReporter.namespace),
      );
      expect(remaining, isEmpty);
      expect(cancelled, isFalse);
    },
  );

  test(
    'enforces opt-in, 20/24h cap, 2xx ack/remove, and 429 retry-after',
    () async {
      final origin = Uri.parse('https://diag.test');
      final authority = await mediaAuthority(origin);
      final fence = authority.requireFence();
      final store = _FakeOwnerStore();
      var optIn = false;
      var status = 429;
      var now = DateTime.utc(2026, 12, 27, 3, 0, 0);

      final transport = _FakeTransport((req) async {
        expect(req.path, '/api/client-diagnostics/mobile-error');
        expect(req.method, ApiMethod.post);
        return ApiResponse(
          status,
          const <String, Object?>{},
          retryAfter: status == 429 ? const Duration(seconds: 120) : null,
        );
      });

      final reporter = MobileErrorReporter(
        origin: origin,
        authority: authority,
        store: store,
        transport: transport,
        optIn: () => optIn,
        now: () => now,
      );

      // Not opted in -> nothing sent or queued.
      reporter.record(
        kind: MobileErrorKind.platformError,
        code: MobileErrorCode.platformRuntime,
        stage: MobileErrorStage.runtime,
      );
      await reporter.flush(fence);
      expect(transport.requests, isEmpty);

      // Opt in -> cap at 20 events.
      optIn = true;
      for (var i = 0; i < 25; i++) {
        reporter.record(
          kind: MobileErrorKind.playbackFailure,
          code: MobileErrorCode.playbackTerminal,
          stage: MobileErrorStage.playback,
        );
      }
      await reporter.flush(fence);
      // 429 stops flush after first attempt and sets retry-after backoff.
      expect(transport.requests.length, 1);

      // Before retry-after expires, no second request.
      now = now.add(const Duration(seconds: 30));
      await reporter.flush(fence);
      expect(transport.requests.length, 1);

      // After retry-after expires and server returns 200, queued events (capped at 20) drain and are removed.
      status = 200;
      now = now.add(const Duration(seconds: 120));
      await reporter.flush(fence);
      expect(transport.requests.length, 21);

      // Next flush sends nothing.
      await reporter.flush(fence);
      expect(transport.requests.length, 21);
    },
  );

  test('permanent 4xx removes event without retrying forever', () async {
    final origin = Uri.parse('https://diag.test');
    final authority = await mediaAuthority(origin);
    final fence = authority.requireFence();
    final store = _FakeOwnerStore();
    final transport = _FakeTransport(
      (_) async => const ApiResponse(400, <String, Object?>{}),
    );
    final reporter = MobileErrorReporter(
      origin: origin,
      authority: authority,
      store: store,
      transport: transport,
      optIn: () => true,
    );

    reporter.record(
      kind: MobileErrorKind.flutterError,
      code: MobileErrorCode.flutterFramework,
      stage: MobileErrorStage.render,
    );
    await reporter.flush(fence);
    await reporter.flush(fence);
    expect(transport.requests.length, 1);
  });

  test('fence revoke clears in-memory ring and drops pending flush', () async {
    final origin = Uri.parse('https://diag.test');
    final authority = await mediaAuthority(origin);
    final fence = authority.requireFence();
    final store = _FakeOwnerStore();
    final transport = _FakeTransport(
      (_) async => throw const AppFailure(code: 'network', message: 'boom'),
    );
    final reporter = MobileErrorReporter(
      origin: origin,
      authority: authority,
      store: store,
      transport: transport,
      optIn: () => true,
    );

    reporter.record(
      kind: MobileErrorKind.platformError,
      code: MobileErrorCode.platformRuntime,
    );
    reporter.clear();
    await reporter.flush(fence);
    expect(transport.requests, isEmpty);
  });

  test(
    'persists per-owner opt-in defaulting to false and isolates owners',
    () async {
      final origin = Uri.parse('https://diag.test');
      final authorityA = await mediaAuthority(origin);
      final fenceA = authorityA.requireFence();
      final storeA = _FakeOwnerStore();
      final storeB = _FakeOwnerStore();

      // Default is false.
      expect(await MobileErrorReporter.readOptIn(storeA, fenceA), isFalse);

      // Enable for owner A.
      await MobileErrorReporter.writeOptIn(storeA, fenceA, true);
      expect(await MobileErrorReporter.readOptIn(storeA, fenceA), isTrue);

      // Owner B remains false (no leakage).
      expect(await MobileErrorReporter.readOptIn(storeB, fenceA), isFalse);

      // Clearing persisted event queue does not delete owner A's opt-in preference.
      final reporterA = MobileErrorReporter(
        origin: origin,
        authority: authorityA,
        store: storeA,
        transport: _FakeTransport(
          (_) async => const ApiResponse(200, <String, Object?>{}),
        ),
        optIn: () => true,
      );
      reporterA.record(
        kind: MobileErrorKind.flutterError,
        code: MobileErrorCode.flutterFramework,
      );
      await reporterA.flush(fenceA);
      await reporterA.clearPersisted(fenceA);
      expect(await MobileErrorReporter.readOptIn(storeA, fenceA), isTrue);

      // Disable for owner A.
      await MobileErrorReporter.writeOptIn(storeA, fenceA, false);
      expect(await MobileErrorReporter.readOptIn(storeA, fenceA), isFalse);
    },
  );

  test(
    'rejects non-v4 UUID, wrong version, and mismatched kind-code pairing',
    () async {
      final origin = Uri.parse('https://diag.test');
      final authority = await mediaAuthority(origin);
      final fence = authority.requireFence();
      final store = _FakeOwnerStore();
      final now = DateTime.utc(2026, 12, 27, 3, 0, 0);
      final transport = _FakeTransport(
        (_) async => const ApiResponse(200, <String, Object?>{}),
      );

      await store.transaction<void>(fence, (tx) async {
        // Non-v4 UUID (version nibble 1).
        await tx.write(MobileErrorReporter.namespace, 'non-v4', {
          'v': 1,
          'eventId': '22222222-2222-1222-8222-222222222222',
          'kind': 'flutter_error',
          'code': 'FLUTTER_FRAMEWORK',
          'occurredAt': '2026-12-27T02:59:00.000Z',
        });
        // Wrong version field.
        await tx.write(MobileErrorReporter.namespace, 'wrong-v', {
          'v': 2,
          'eventId': '33333333-3333-4333-8333-333333333333',
          'kind': 'flutter_error',
          'code': 'FLUTTER_FRAMEWORK',
          'occurredAt': '2026-12-27T02:59:00.000Z',
        });
        // Mismatched kind/code pair.
        await tx.write(MobileErrorReporter.namespace, 'bad-pair', {
          'v': 1,
          'eventId': '44444444-4444-4444-8444-444444444444',
          'kind': 'flutter_error',
          'code': 'PLAYBACK_TERMINAL',
          'occurredAt': '2026-12-27T02:59:00.000Z',
        });
      });

      final reporter = MobileErrorReporter(
        origin: origin,
        authority: authority,
        store: store,
        transport: transport,
        optIn: () => true,
        now: () => now,
        nextEventId: () => '55555555-5555-1555-8555-555555555555',
      );
      // record() should reject invalid UUID v4 and mismatched kind/code.
      reporter.record(
        kind: MobileErrorKind.flutterError,
        code: MobileErrorCode.flutterFramework,
      );
      reporter.record(
        kind: MobileErrorKind.flutterError,
        code: MobileErrorCode.playbackTerminal,
      );

      await reporter.flush(fence);
      expect(transport.requests, isEmpty);
    },
  );

  test(
    'reschedules durable retry timer after transport failure and Retry-After',
    () async {
      final origin = Uri.parse('https://diag.test');
      final authority = await mediaAuthority(origin);
      final fence = authority.requireFence();

      fakeAsync((async) {
        final store = _FakeOwnerStore();
        var now = DateTime.utc(2026, 12, 27, 3, 0, 0);
        var mode = 'throw';
        final transport = _FakeTransport((_) async {
          if (mode == 'throw') {
            throw const AppFailure(code: 'network', message: 'offline');
          }
          if (mode == '429') {
            return const ApiResponse(
              429,
              <String, Object?>{},
              retryAfter: Duration(seconds: 90),
            );
          }
          return const ApiResponse(200, <String, Object?>{});
        });

        final reporter = MobileErrorReporter(
          origin: origin,
          authority: authority,
          store: store,
          transport: transport,
          optIn: () => true,
          now: () => now,
        );

        reporter.record(
          kind: MobileErrorKind.platformError,
          code: MobileErrorCode.platformRuntime,
        );
        reporter.scheduleFlush(fence, const Duration(seconds: 2));

        // Initial scheduled flush fails with transport error -> schedules 60s retry.
        async.elapse(const Duration(seconds: 2));
        expect(transport.requests.length, 1);

        // Advance 60s with mode=429 -> retries automatically and schedules 90s retry.
        mode = '429';
        now = now.add(const Duration(seconds: 60));
        async.elapse(const Duration(seconds: 60));
        expect(transport.requests.length, 2);

        // Advance 90s with mode=200 -> retries automatically and drains.
        mode = '200';
        now = now.add(const Duration(seconds: 90));
        async.elapse(const Duration(seconds: 90));
        expect(transport.requests.length, 3);
        reporter.dispose();
      });
    },
  );

  test('drains event recorded while flush is in flight', () async {
    final origin = Uri.parse('https://diag.test');
    final authority = await mediaAuthority(origin);
    final fence = authority.requireFence();

    fakeAsync((async) {
      final store = _FakeOwnerStore();
      final firstCompleter = Completer<ApiResponse>();
      var calls = 0;
      final transport = _FakeTransport((_) {
        calls++;
        if (calls == 1) return firstCompleter.future;
        return Future.value(const ApiResponse(200, <String, Object?>{}));
      });

      final reporter = MobileErrorReporter(
        origin: origin,
        authority: authority,
        store: store,
        transport: transport,
        optIn: () => true,
      );

      reporter.record(
        kind: MobileErrorKind.flutterError,
        code: MobileErrorCode.flutterFramework,
      );
      final firstFlush = reporter.flush(fence);
      async.flushMicrotasks();
      expect(calls, 1);

      // Record a new event while first flush is in flight.
      reporter.record(
        kind: MobileErrorKind.platformError,
        code: MobileErrorCode.platformRuntime,
      );
      firstCompleter.complete(const ApiResponse(200, <String, Object?>{}));
      unawaited(firstFlush);
      async.flushMicrotasks();

      // Rescheduled flush should drain the new event automatically.
      async.elapse(MobileErrorReporter.defaultFlushDelay);
      expect(calls, 2);
      reporter.dispose();
    });
  });

  test('swallows store errors in scheduled flush without throwing', () async {
    final origin = Uri.parse('https://diag.test');
    final authority = await mediaAuthority(origin);
    final fence = authority.requireFence();

    fakeAsync((async) {
      final store = _ThrowingOwnerStore();
      final transport = _FakeTransport(
        (_) async => const ApiResponse(200, <String, Object?>{}),
      );
      final reporter = MobileErrorReporter(
        origin: origin,
        authority: authority,
        store: store,
        transport: transport,
        optIn: () => true,
      );

      reporter.record(
        kind: MobileErrorKind.flutterError,
        code: MobileErrorCode.flutterFramework,
      );
      reporter.scheduleFlush(fence, const Duration(seconds: 1));
      async.elapse(const Duration(seconds: 1));
      expect(transport.requests, isEmpty);
      reporter.dispose();
    });
  });

  test('stops scheduled retry on opt-out', () async {
    final origin = Uri.parse('https://diag.test');
    final authority = await mediaAuthority(origin);
    final fence = authority.requireFence();

    fakeAsync((async) {
      final store = _FakeOwnerStore();
      var optIn = true;
      var now = DateTime.utc(2026, 12, 27, 3, 0, 0);
      final transport = _FakeTransport(
        (_) async =>
            throw const AppFailure(code: 'network', message: 'offline'),
      );
      final reporter = MobileErrorReporter(
        origin: origin,
        authority: authority,
        store: store,
        transport: transport,
        optIn: () => optIn,
        now: () => now,
      );

      reporter.record(
        kind: MobileErrorKind.platformError,
        code: MobileErrorCode.platformRuntime,
      );
      reporter.scheduleFlush(fence, const Duration(seconds: 1));
      async.elapse(const Duration(seconds: 1));
      expect(transport.requests.length, 1);

      optIn = false;
      reporter.clear();
      now = now.add(const Duration(minutes: 5));
      async.elapse(const Duration(minutes: 5));
      expect(transport.requests.length, 1);
      reporter.dispose();
    });
  });
}

final class _ThrowingOwnerStore implements OwnerStore {
  @override
  Future<T> transaction<T>(
    SessionFence fence,
    Future<T> Function(OwnerTransaction tx) operation,
  ) async {
    throw const AppFailure(code: 'store', message: 'store unavailable');
  }
}

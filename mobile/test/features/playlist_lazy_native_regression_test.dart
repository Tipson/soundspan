import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:soundspan/core/network/api_transport.dart';
import 'package:soundspan/design_system/theme.dart';
import 'package:soundspan/features/library/library_models.dart';
import 'package:soundspan/features/likes/preference_controller.dart';
import 'package:soundspan/features/playlists/playlist_controller.dart';
import 'package:soundspan/features/playlists/playlist_detail_screen.dart';

import '../support/collection_fixtures.dart';
import 'playlist_journey_test.dart' show detail, item, repository;

void main() {
  testWidgets(
    'scrolling fetches the next page once and appends playable rows',
    (tester) async {
      final pending = Completer<ApiResponse>();
      final transport = CollectionTransport((request, _) {
        if (request.query['cursor'] != null) return pending.future;
        return ApiResponse(
          200,
          detail(List.generate(100, item), total: 101, cursor: 'next'),
        );
      });
      final played = <CollectionPlaybackRequest>[];
      await _openPlaylist(
        tester,
        transport,
        onPlay: (request) async {
          played.add(request);
        },
      );
      expect(transport.requests.map((r) => r.query['cursor']), [null]);

      await tester.scrollUntilVisible(
        find.text('Песня 99'),
        500,
        maxScrolls: 50,
      );
      await tester.pump();
      expect(transport.requests.map((r) => r.query['cursor']), [null, 'next']);
      expect(find.text('Загрузить ещё'), findsNothing);
      expect(find.bySemanticsLabel('Загружаем ещё треки'), findsOneWidget);

      await tester.drag(find.byType(CustomScrollView), const Offset(0, -300));
      await tester.pump();
      expect(transport.requests, hasLength(2));
      expect(played, isEmpty);

      pending.complete(ApiResponse(200, detail([item(100)], total: 101)));
      await tester.pumpAndSettle();
      await tester.scrollUntilVisible(find.text('Песня 100'), 250);
      await tester.pumpAndSettle();
      await tester.tap(find.text('Песня 100'));
      await tester.pumpAndSettle();
      expect(played.single.startIndex, 100);
      expect(played.single.tracks, hasLength(101));
      expect(played.single.fence, collectionFence);
      expect(transport.requests, hasLength(2));
    },
  );

  testWidgets('failed continuation keeps rows and only retries on request', (
    tester,
  ) async {
    var nextAttempts = 0;
    final transport = CollectionTransport((request, _) {
      if (request.query['cursor'] == null) {
        return ApiResponse(
          200,
          detail(List.generate(100, item), total: 101, cursor: 'next'),
        );
      }
      if (++nextAttempts == 1) return const ApiResponse(503, null);
      return ApiResponse(200, detail([item(100)], total: 101));
    });
    await _openPlaylist(tester, transport);

    await tester.scrollUntilVisible(
      find.text('Повторить'),
      500,
      maxScrolls: 50,
    );
    await tester.pumpAndSettle();
    expect(find.text('Песня 99'), findsOneWidget);
    expect(find.text('Не удалось загрузить ещё треки'), findsOneWidget);
    expect(nextAttempts, 1);
    await tester.drag(find.byType(CustomScrollView), const Offset(0, -300));
    await tester.pumpAndSettle();
    expect(nextAttempts, 1);

    await tester.tap(find.text('Повторить'));
    await tester.pumpAndSettle();
    expect(transport.requests.map((r) => r.query['cursor']), [
      null,
      'next',
      'next',
    ]);
    expect(find.text('Песня 100'), findsOneWidget);
    expect(find.text('Повторить'), findsNothing);
  });

  testWidgets('fills a viewport whose first page is too short to scroll', (
    tester,
  ) async {
    final transport = CollectionTransport(
      (request, _) => ApiResponse(
        200,
        request.query['cursor'] == null
            ? detail([item(0)], total: 2, cursor: 'next')
            : detail([item(1)], total: 2),
      ),
    );
    await _openPlaylist(tester, transport);
    expect(transport.requests.map((r) => r.query['cursor']), [null, 'next']);
    expect(find.text('Песня 1'), findsOneWidget);
    expect(find.text('Загрузить ещё'), findsNothing);
  });

  test('retry accepts a cursor first seen in a rejected page', () async {
    final authority = CollectionAuthority();
    var nextAttempts = 0;
    final transport = CollectionTransport((request, _) {
      return ApiResponse(200, switch (request.query['cursor']) {
        null => detail([item(0)], total: 3, cursor: 'next'),
        'next' => detail(
          [item(1)],
          total: ++nextAttempts == 1 ? 1 : 3,
          cursor: 'last',
        ),
        _ => detail([item(2)], total: 3),
      });
    });
    final controller = PlaylistController(
      repository: repository(authority, transport),
    );
    addTearDown(controller.dispose);
    addTearDown(authority.updates.close);

    await controller.open('p');
    await controller.loadMore();
    expect(controller.state.loadMoreFailure, isNotNull);
    await controller.loadMore();
    expect(controller.state.loadMoreFailure, isNull);
    await controller.loadMore();
    expect(controller.state.detail?.complete, isTrue);
    expect(transport.requests.map((r) => r.query['cursor']), [
      null,
      'next',
      'next',
      'last',
    ]);
  });

  for (final scale in [1.0, 2.0]) {
    testWidgets(
      'large playlist mounts bounded rows and plays exact scrolled occurrence at scale$scale',
      (tester) async {
        tester.view.physicalSize = const Size(320, 844);
        tester.view.devicePixelRatio = 1;
        addTearDown(tester.view.resetPhysicalSize);
        addTearDown(tester.view.resetDevicePixelRatio);
        final a = CollectionAuthority();
        final t = CollectionTransport(
          (_, _) => ApiResponse(200, detail(List.generate(100, item))),
        );
        final c = PlaylistController(repository: repository(a, t));
        final p = PreferenceController(
          transport: t,
          authority: a,
          fence: collectionFence,
        );
        CollectionPlaybackRequest? played;
        await c.open('p');
        await tester.pumpWidget(
          MaterialApp(
            theme: SoundspanTheme.dark(),
            builder: (context, child) => MediaQuery(
              data: MediaQuery.of(context)
                  .copyWith(textScaler: TextScaler.linear(scale)),
              child: child!,
            ),
            home: PlaylistDetailScreen(
              controller: c,
              preferences: p,
              autoLoad: false,
              onPlay: (request) async => played = request,
            ),
          ),
        );
        await tester.pumpAndSettle();
        final rows = find.byWidgetPredicate(
          (w) =>
              w.key is ValueKey<String> &&
              (w.key! as ValueKey<String>).value.startsWith('playlist-row-'),
        );
        expect(rows.evaluate().length, inExclusiveRange(0, 30));
        await tester.scrollUntilVisible(
          find.text('Песня 99'),
          500,
          maxScrolls: 50,
        );
        await tester.pumpAndSettle();
        await tester.tap(find.text('Песня 99'));
        await tester.pumpAndSettle();
        expect(played!.startIndex, 99);
        expect(played!.tracks, hasLength(100));
        expect(played!.fence, collectionFence);
        expect(rows.evaluate().length, lessThan(30));
        expect(tester.takeException(), isNull);
        await tester.pumpWidget(const SizedBox());
        c.dispose();
        p.dispose();
        await a.updates.close();
      },
    );
  }
}

Future<void> _openPlaylist(
  WidgetTester tester,
  CollectionTransport transport, {
  Future<void> Function(CollectionPlaybackRequest)? onPlay,
}) async {
  final authority = CollectionAuthority();
  final controller = PlaylistController(
    repository: repository(authority, transport),
  );
  final preferences = PreferenceController(
    transport: transport,
    authority: authority,
    fence: collectionFence,
  );
  addTearDown(() async {
    await tester.pumpWidget(const SizedBox());
    preferences.dispose();
    controller.dispose();
    await authority.updates.close();
  });
  await tester.pumpWidget(
    MaterialApp(
      theme: SoundspanTheme.dark(),
      home: PlaylistDetailScreen(
        controller: controller,
        preferences: preferences,
        playlistId: 'p',
        onPlay: onPlay ?? (_) async {},
      ),
    ),
  );
  await tester.pumpAndSettle();
}

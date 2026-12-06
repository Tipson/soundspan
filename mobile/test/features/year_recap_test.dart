import 'dart:ui' show SemanticsAction;

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:soundspan/core/network/api_transport.dart';
import 'package:soundspan/core/network/network_policy.dart';
import 'package:soundspan/features/history/history_repository.dart';
import 'package:soundspan/features/history/year_recap.dart';

import '../support/collection_fixtures.dart';

Map<String, Object?> report(int year, {int plays = 3}) => {
  'year': year,
  'playCount': plays,
  'measuredPlayCount': plays == 0 ? 0 : 1,
  'listenedSeconds': plays == 0 ? 0 : 60.5,
  'topArtists': plays == 0
      ? []
      : [
          {'name': 'Мой артист', 'plays': 3},
        ],
  'topTracks': plays == 0
      ? []
      : [
          {
            'title': 'Длинное название трека (feat. Первый артист) (DJ Remix) и ещё слова',
            'artist': 'Мой артист',
            'plays': 3,
          },
        ],
  'sources': plays == 0
      ? []
      : [
          {'source': 'library', 'plays': 3, 'listenedSeconds': 60.5},
        ],
};

void main() {
  testWidgets('recap card exposes its own actionable button', (tester) async {
    var opened = false;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: ListView(
            children: [
              YearRecapCard(onOpen: () => opened = true),
              const Text('Ваши прослушивания'),
            ],
          ),
        ),
      ),
    );
    final node = tester.getSemantics(find.byType(YearRecapCard));
    expect(node.getSemanticsData().label, 'Итоги года\nТвой год в музыке');
    expect(node.getSemanticsData().hasAction(SemanticsAction.tap), isTrue);
    expect(node.getSemanticsData().flagsCollection.isButton, isTrue);
    await tester.tap(find.byType(YearRecapCard));
    expect(opened, isTrue);
  });
  test(
    'recap requests the selected UTC year using the owner transport',
    () async {
      final authority = CollectionAuthority();
      final transport = CollectionTransport((request, fence) {
        expect(request.method, ApiMethod.get);
        expect(request.path, '/api/plays/year-recap');
        expect(request.query, {'year': '2025'});
        expect(fence, collectionFence);
        return ApiResponse(200, report(2025));
      });
      final repository = HistoryRepository(
        transport: transport,
        authority: authority,
        fence: collectionFence,
        networkPolicy: const NetworkPolicy.online(),
      );
      addTearDown(authority.updates.close);
      addTearDown(repository.dispose);
      final recap = await repository.yearRecap(2025);
      expect(recap.measuredPlayCount, 1);
      expect(recap.listenedSeconds, 60.5);
      expect(recap.tracks.single.plays, 3);
      expect(transport.requests, hasLength(1));
    },
  );
  testWidgets('story can advance, swipe back, replay and read another year', (
    tester,
  ) async {
    final semantics = tester.ensureSemantics();

    tester.view.physicalSize = const Size(320, 568);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final calls = <int>[];
    await tester.pumpWidget(
      MaterialApp(
        home: YearRecapScreen(
          currentYear: 2026,
          load: (year) async {
            calls.add(year);
            return YearRecap.fromJson(
              report(year, plays: year == 2026 ? 3 : 0),
            );
          },
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('Твой год\nв музыке'), findsOneWidget);
    await tester.tap(find.byTooltip('Далее'));
    await tester.pumpAndSettle();
    expect(find.text('Время в музыке'), findsOneWidget);
    await tester.drag(find.byType(PageView), const Offset(250, 0));
    await tester.pumpAndSettle();
    expect(find.text('Твой год\nв музыке'), findsOneWidget);
    for (var i = 0; i < 5; i++) {
      await tester.tap(find.byTooltip('Далее'));
      await tester.pumpAndSettle();
      if (i == 3) {
        expect(find.text('1 мин'), findsOneWidget);
        expect(
          find.bySemanticsLabel(RegExp('3 прослушивания')),
          findsOneWidget,
        );
      }
    }
    expect(find.text('На первом месте — Мой артист'), findsOneWidget);
    await tester.tap(find.text('Смотреть снова'));
    await tester.pumpAndSettle();
    expect(find.text('Твой год\nв музыке'), findsOneWidget);
    await tester.tap(find.byTooltip('Выбрать год'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('2025').last);
    await tester.pumpAndSettle();
    expect(calls, [2026, 2025]);
    expect(find.text('В этом году нет прослушиваний'), findsOneWidget);
    semantics.dispose();
    expect(tester.takeException(), isNull);
  });

  testWidgets('failed request can be retried', (tester) async {
    var calls = 0;
    await tester.pumpWidget(
      MaterialApp(
        home: YearRecapScreen(
          currentYear: 2026,
          load: (year) async {
            if (calls++ == 0) throw StateError('offline');
            return YearRecap.fromJson(report(year));
          },
        ),
      ),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.text('Повторить'));
    await tester.pumpAndSettle();
    expect(find.text('Твой год\nв музыке'), findsOneWidget);
  });
}

import 'dart:async';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart' show LogicalKeyboardKey;
import 'package:flutter_test/flutter_test.dart';
import 'package:soundspan/core/model/app_failure.dart';
import 'package:soundspan/features/player/track_audio_admin_sheet.dart';
import 'package:soundspan/playback/resolved_media.dart';
import 'package:soundspan/playback/track_audio_admin.dart';

const _empty = TrackAudioAdminState(draftId: null, publishedId: null);
const _draft = TrackAudioAdminState(draftId: 'draft-1', publishedId: null);
const _published = TrackAudioAdminState(draftId: null, publishedId: 'draft-1');
const _choose = 'Выбрать MP3';
const _upload = 'Загрузить черновик';
const _publish = 'Опубликовать для всех';
const _withdraw = 'Снять с публикации';
const _import = 'В черновик';
const _preview = 'Прослушать черновик';
const _stop = 'Остановить предпрослушивание';
const _sefonLink = 'https://sefon.pro/mp3/123-song/';
const _candidate = SefonTrackCandidate(
  title: 'Полная запись',
  artist: 'Исполнитель',
  url: _sefonLink,
);
const _otherCandidate = SefonTrackCandidate(
  title: 'Другая запись',
  artist: 'Другой исполнитель',
  url: 'https://sefon.pro/mp3/456-other/',
);

Future<void> _open(
  WidgetTester tester, {
  Future<TrackAudioAdminState> Function()? load,
  Future<TrackAudioAdminState> Function(Uint8List)? upload,
  Future<List<SefonTrackCandidate>> Function()? searchSefon,
  Future<TrackAudioAdminState> Function(String, String?)? importSefon,
  Future<void> Function(String, MediaCancellation, ValueChanged<Duration>)?
  playDraft,
  Future<TrackAudioAdminState> Function(String)? publish,
  Future<TrackAudioAdminState> Function(String)? withdraw,
  Future<({String name, Uint8List bytes})?> Function()? pickFile,
  bool Function()? isCurrent,
  VoidCallback? onDispose,
  double scale = 1,
}) async {
  await tester.pumpWidget(
    MaterialApp(
      builder: (context, child) => MediaQuery(
        data: MediaQuery.of(context)
            .copyWith(textScaler: TextScaler.linear(scale)),
        child: child!,
      ),
      home: Scaffold(
        body: Builder(
          builder: (context) => TextButton(
            onPressed: () => TrackAudioAdminSheet.show(
              context,
              trackTitle: 'Очень длинное название любимой песни',
              load: load ?? () async => _empty,
              upload: upload ?? (_) async => _draft,
              searchSefon: searchSefon ?? () async => [_candidate],
              importSefon: importSefon ?? (_, _) async => _draft,
              playDraft: playDraft ?? (_, _, _) async {},
              publish: publish ?? (_) async => _published,
              withdraw: withdraw ?? (_) async => _empty,
              pickFile: pickFile ?? () async => null,
              isCurrent: isCurrent ?? () => true,
              onDispose: onDispose,
            ),
            child: const Text('Открыть'),
          ),
        ),
      ),
    ),
  );
  await _tap(tester, 'Открыть');
}

Future<void> _tap(WidgetTester tester, String label) async {
  final target = find.text(label);
  await tester.ensureVisible(target);
  await tester.tap(target);
  await tester.pumpAndSettle();
}

void main() {
  testWidgets('selects, stages, publishes and withdraws exact versions', (
    tester,
  ) async {
    final bytes = Uint8List.fromList([1, 2, 3]);
    final calls = <Object>[];
    await _open(
      tester,
      pickFile: () async => (name: 'полная версия.MP3', bytes: bytes),
      upload: (body) async {
        calls.add(body);
        return _draft;
      },
      publish: (id) async {
        calls.add('publish $id');
        return _published;
      },
      withdraw: (id) async {
        calls.add('withdraw $id');
        return _empty;
      },
    );

    expect(find.text(_publish), findsNothing);
    await _tap(tester, _choose);
    expect(find.text('полная версия.MP3'), findsOneWidget);
    expect(calls, isEmpty);
    await _tap(tester, _upload);
    expect(calls, [bytes]);
    expect(find.text(_withdraw), findsNothing);
    expect(find.text(_preview), findsOneWidget);
    await _tap(tester, _publish);
    expect(calls, [bytes, 'publish draft-1']);
    expect(find.text(_publish), findsNothing);
    await _tap(tester, _withdraw);
    expect(calls, [bytes, 'publish draft-1', 'withdraw draft-1']);
    expect(find.text(_withdraw), findsNothing);
  });

  testWidgets('automatically finds Sefon and stages a selected private draft', (
    tester,
  ) async {
    await tester.binding.setSurfaceSize(const Size(320, 620));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    var searches = 0;
    final calls = <Object>[];
    final playbackDone = Completer<void>();
    await _open(
      tester,
      load: () async => const TrackAudioAdminState(
        draftId: 'old-draft',
        publishedId: 'old-publication',
      ),
      searchSefon: () async {
        searches++;
        return [_otherCandidate, _candidate];
      },
      importSefon: (url, expectedDraftId) async {
        calls.add((url, expectedDraftId));
        return const TrackAudioAdminState(
          draftId: 'draft-1',
          publishedId: 'old-publication',
        );
      },
      playDraft: (id, cancellation, onPosition) {
        calls.add('preview $id');
        onPosition(const Duration(seconds: 3));
        cancellation.listen(() {
          calls.add('stop');
          playbackDone.complete();
        });
        return playbackDone.future;
      },
      publish: (id) async {
        calls.add('publish $id');
        return _published;
      },
    );

    expect(searches, 1);
    expect(find.byType(TextField), findsNothing);
    expect(find.text(_candidate.title), findsOneWidget);
    expect(find.text(_candidate.artist), findsOneWidget);
    expect(find.text(_otherCandidate.title), findsOneWidget);
    expect(calls, isEmpty);
    await _tap(tester, _candidate.title);
    expect(calls, [(_sefonLink, 'old-draft')]);
    expect(find.text('Без цензуры · опубликовано'), findsOneWidget);
    await _tap(tester, _preview);
    expect(calls, [(_sefonLink, 'old-draft'), 'preview draft-1']);
    expect(find.text('Предпрослушивание · 0:03'), findsOneWidget);
    expect(find.text(_stop), findsOneWidget);
    await _tap(tester, _publish);
    expect(calls, [
      (_sefonLink, 'old-draft'),
      'preview draft-1',
      'stop',
      'publish draft-1',
    ]);
    expect(find.text(_preview), findsNothing);
  });

  testWidgets('Sefon search failure leaves MP3 upload usable and can retry', (
    tester,
  ) async {
    var searches = 0;
    await _open(
      tester,
      searchSefon: () async {
        if (++searches == 1) {
          throw const AppFailure(
            code: 'search_unavailable',
            message: 'Unavailable',
            statusCode: 502,
          );
        }
        return [];
      },
      pickFile: () async => (name: 'full.mp3', bytes: Uint8List(1)),
    );

    await _tap(tester, _choose);
    expect(find.text('full.mp3'), findsOneWidget);
    await _tap(tester, 'Повторить поиск Sefon');
    expect(find.text('В Sefon ничего не найдено.'), findsOneWidget);
    expect(searches, 2);
  });

  testWidgets('closing the sheet cancels a preview that is still starting', (
    tester,
  ) async {
    final playbackDone = Completer<void>();
    MediaCancellation? active;
    await _open(
      tester,
      load: () async => _draft,
      playDraft: (_, cancellation, _) {
        active = cancellation;
        cancellation.listen(playbackDone.complete);
        return playbackDone.future;
      },
    );

    await _tap(tester, _preview);
    final close = find.byTooltip('Закрыть');
    await tester.ensureVisible(close);
    await tester.tap(close);
    await tester.pumpAndSettle();
    expect(active?.isCancelled, isTrue);
    expect(find.text('Полная версия трека'), findsNothing);
  });

  for (final (code, status, message) in [
    ('not_found', 404, 'Эта версия сервера не поддерживает замену аудио.'),
    ('unauthorized', 401, 'Для замены аудио войдите с правами администратора.'),
    ('forbidden', 403, 'Для замены аудио войдите с правами администратора.'),
    (
      'offline_mode',
      null,
      'Отключите офлайн-режим, чтобы управлять версиями трека.',
    ),
  ]) {
    testWidgets('explains unavailable management for $code', (tester) async {
      await _open(
        tester,
        load: () async => throw AppFailure(
          code: code,
          message: 'Management unavailable',
          statusCode: status,
        ),
      );

      expect(find.text(message), findsOneWidget);
      expect(find.text(_choose), findsNothing);
      expect(find.text(_publish), findsNothing);
    });
  }

  testWidgets('failed publication reloads the exact current draft', (
    tester,
  ) async {
    var reads = 0;
    final calls = <String>[];
    await _open(
      tester,
      load: () async => ++reads == 1
          ? _draft
          : const TrackAudioAdminState(draftId: 'new-draft', publishedId: null),
      publish: (id) async {
        calls.add(id);
        if (id == 'draft-1') {
          throw const AppFailure(
            code: 'version_changed',
            message: 'Версия изменилась.',
            statusCode: 409,
          );
        }
        return _published;
      },
    );

    await _tap(tester, _publish);
    expect(calls, ['draft-1']);
    expect(find.textContaining('загрузите MP3 заново'), findsOneWidget);
    expect(find.text(_publish), findsNothing);
    expect(find.text(_choose), findsNothing);
    await _tap(tester, 'Обновить версии');
    await _tap(tester, _publish);
    expect(calls, ['draft-1', 'new-draft']);
  });

  testWidgets('size limit prevents staging or retaining an oversized file', (
    tester,
  ) async {
    var uploaded = false;
    await _open(
      tester,
      pickFile: () async =>
          (name: 'oversized.mp3', bytes: Uint8List(16 * 1024 * 1024 + 1)),
      upload: (_) async {
        uploaded = true;
        return _draft;
      },
    );

    await _tap(tester, _choose);
    expect(
      find.text('Выберите непустой MP3 размером до 16 МиБ.'),
      findsOneWidget,
    );
    expect(find.text('oversized.mp3'), findsNothing);
    expect(uploaded, isFalse);
  });

  testWidgets('a selected replacement blocks publishing an older draft', (
    tester,
  ) async {
    final publications = <String>[];
    await _open(
      tester,
      load: () async => _draft,
      pickFile: () async => (name: 'replacement.mp3', bytes: Uint8List(1)),
      upload: (_) async =>
          const TrackAudioAdminState(draftId: 'new-draft', publishedId: null),
      publish: (id) async {
        publications.add(id);
        return _published;
      },
    );

    final publishButton = find.ancestor(
      of: find.text(_publish),
      matching: find.byType(FilledButton),
    );
    await _tap(tester, _choose);
    expect(tester.widget<FilledButton>(publishButton).onPressed, isNull);
    await _tap(tester, 'Сбросить выбор файла');
    expect(tester.widget<FilledButton>(publishButton).onPressed, isNotNull);
    await _tap(tester, _choose);
    await _tap(tester, _upload);
    await _tap(tester, _publish);
    expect(publications, ['new-draft']);
  });

  testWidgets('an open chooser cannot supply a file to a stale session', (
    tester,
  ) async {
    var current = true;
    final selected = Completer<({String name, Uint8List bytes})?>();
    await _open(
      tester,
      pickFile: () => selected.future,
      isCurrent: () => current,
    );

    await tester.tap(find.text(_choose));
    await tester.pump();
    current = false;
    selected.complete((name: 'private.mp3', bytes: Uint8List(1)));
    await tester.pumpAndSettle();

    expect(find.text('private.mp3'), findsNothing);
    expect(find.text(_upload), findsNothing);
    expect(find.text('Сеанс завершён.'), findsOneWidget);
  });

  testWidgets('actions stay reachable at large text and Escape dismisses', (
    tester,
  ) async {
    await tester.binding.setSurfaceSize(const Size(320, 500));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    var disposed = false;
    await _open(
      tester,
      scale: 2,
      onDispose: () => disposed = true,
      load: () async => const TrackAudioAdminState(
        draftId: 'draft-2',
        publishedId: 'draft-1',
      ),
    );

    for (final label in [_import, _choose, _preview, _publish, _withdraw]) {
      final target = find.text(label);
      await tester.ensureVisible(target);
      await tester.pumpAndSettle();
      expect(target.hitTestable(), findsOneWidget);
    }
    await tester.sendKeyEvent(LogicalKeyboardKey.escape);
    await tester.pumpAndSettle();
    expect(find.text('Полная версия трека'), findsNothing);
    expect(disposed, isTrue);
    expect(tester.takeException(), isNull);
  });
}

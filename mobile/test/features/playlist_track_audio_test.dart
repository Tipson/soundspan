import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:soundspan/core/model/track_ref.dart';
import 'package:soundspan/core/network/api_transport.dart';
import 'package:soundspan/design_system/theme.dart';
import 'package:soundspan/features/likes/preference_controller.dart';
import 'package:soundspan/features/playlists/playlist_controller.dart';
import 'package:soundspan/features/playlists/playlist_detail_screen.dart';
import 'package:soundspan/features/search/catalog_actions.dart';

import '../support/collection_fixtures.dart';
import 'playlist_journey_test.dart' show detail, item, repository;

void main() {
  for (final isAdmin in [true, false]) {
    testWidgets('playlist replacement requires admin access ($isAdmin)', (
      tester,
    ) async {
      final authority = CollectionAuthority();
      final unavailable = item(0)..['playback'] = {'isPlayable': false};
      final transport = CollectionTransport(
        (_, _) => ApiResponse(200, detail([unavailable])),
      );
      final controller = PlaylistController(
        repository: repository(authority, transport),
      );
      final preferences = PreferenceController(
        transport: transport,
        authority: authority,
        fence: collectionFence,
      );
      addTearDown(controller.dispose);
      addTearDown(preferences.dispose);
      addTearDown(authority.updates.close);
      final managed = <TrackRef>[];
      await controller.open('p');
      await tester.pumpWidget(
        MaterialApp(
          theme: SoundspanTheme.dark(),
          home: PlaylistDetailScreen(
            controller: controller,
            preferences: preferences,
            autoLoad: false,
            onPlay: (_) async {},
            trackActions: CatalogActions(
              canManageAudio: (_, fence) async =>
                  isAdmin && fence == collectionFence,
              manageAudio: (track, fence) {
                expect(fence, collectionFence);
                managed.add(track.ref);
              },
            ),
          ),
        ),
      );
      await tester.tap(find.byKey(const ValueKey('playlist-item-menu-item-0')));
      await tester.pumpAndSettle();
      final replace = find.text('Заменить аудио');
      expect(find.text('Слушать отсюда'), findsNothing);
      expect(replace, isAdmin ? findsOneWidget : findsNothing);
      if (isAdmin) {
        await tester.tap(replace);
        await tester.pumpAndSettle();
        expect(managed, [const LibraryTrackRef('local-0')]);
      }
    });
  }
}

import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart' show ScrollDirection;

import '../../core/model/track.dart';
import '../../design_system/track_row.dart';
import '../../design_system/tokens.dart';
import '../library/library_models.dart';
import 'lyrics_controller.dart';

typedef ExtrasTrackAction = FutureOr<void> Function(
  Track track,
  ExtrasActionTarget target,
);

class ExtrasContents {
  const ExtrasContents({
    required this.header,
    this.count = 0,
    this.itemBuilder,
    this.footer = const [],
    this.listBuilder,
  });
  final List<Widget> header;
  final int count;
  final Widget Function(BuildContext, int)? itemBuilder;
  final List<Widget> footer;
  final Widget Function(int itemCount, IndexedWidgetBuilder itemBuilder)?
  listBuilder;
}

/// Lazy scroll body, accessible Back during loading, lifetime action retirement.
class ExtrasFrame extends StatefulWidget {
  const ExtrasFrame({
    super.key,
    required this.controller,
    required this.title,
    required this.contents,
    this.onMount,
    this.onRetry,
  });
  final ExtrasController controller;
  final String title;
  final ExtrasContents Function(BuildContext) contents;
  final VoidCallback? onMount, onRetry;
  @override
  State<ExtrasFrame> createState() => _ExtrasFrameState();
}

class _ExtrasFrameState extends State<ExtrasFrame> {
  @override
  void initState() {
    super.initState();
    widget.onMount?.call();
  }

  @override
  void didUpdateWidget(ExtrasFrame old) {
    super.didUpdateWidget(old);
    if (old.controller != widget.controller) {
      old.controller.reset();
      widget.onMount?.call();
    }
  }

  @override
  void dispose() {
    widget.controller.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => AnimatedBuilder(
    animation: widget.controller,
    builder: (context, _) {
      final c = widget.controller, body = widget.contents(context);
      final itemCount = c.isCurrent ? body.count + 1 + body.footer.length : 1;
      Widget buildItem(BuildContext context, int index) {
        if (index > body.count) {
          return body.footer[index - body.count - 1];
        }
        if (index > 0) return body.itemBuilder!(context, index - 1);
        return Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            if (!c.isCurrent)
              const Text('Аккаунт изменился. Откройте раздел снова.')
            else
              ...body.header,
            if (c.isCurrent &&
                !c.repository.networkPolicy.networkAllowed &&
                c.failure?.code != 'offline_mode')
              const Padding(
                padding: EdgeInsets.symmetric(vertical: 12),
                child: Text(
                  'Включён офлайн-режим. Этот раздел требует подключения.',
                ),
              ),
            if (c.busy)
              const Padding(
                padding: EdgeInsets.symmetric(vertical: 16),
                child: LinearProgressIndicator(semanticsLabel: 'Загрузка'),
              ),
            if (c.failure != null && c.isCurrent) ...[
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 12),
                child: Text(
                  c.failure!.message,
                  style: const TextStyle(color: MusicColors.error),
                ),
              ),
              if (widget.onRetry != null)
                TextButton(
                  onPressed: c.busy ? null : widget.onRetry,
                  child: const Text('Повторить'),
                ),
            ],
          ],
        );
      }

      return PopScope(
        onPopInvokedWithResult: (popped, result) {
          if (popped) c.cancel();
        },
        child: Scaffold(
          appBar: AppBar(
            leading: IconButton(
              tooltip: 'Назад',
              icon: const Icon(Icons.arrow_back),
              onPressed: () {
                c.reset();
                Navigator.maybePop(context);
              },
            ),
            title: Text(
              widget.title,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
          ),
          body: SafeArea(
            top: false,
            child:
                (c.isCurrent ? body.listBuilder : null)?.call(
                  itemCount,
                  buildItem,
                ) ??
                ListView.builder(
                  padding: const EdgeInsets.fromLTRB(20, 12, 20, 32),
                  itemCount: itemCount,
                  itemBuilder: buildItem,
                ),
          ),
        ),
      );
    },
  );
}

/// Display/actions never discard unsupported rows or invent a provider fallback.
class ExtrasTrackTile extends StatelessWidget {
  const ExtrasTrackTile({
    super.key,
    required this.track,
    required this.controller,
    required this.onPlay,
    this.subtitle,
    this.onActions,
    this.onEnqueue,
  });
  final Track track;
  final ExtrasController controller;
  final VoidCallback onPlay;
  final String? subtitle;
  final ExtrasTrackAction? onActions;
  final VoidCallback? onEnqueue;
  Future<void> _actions(BuildContext context) async {
    final target = controller.target([track]);
    try {
      await target.assertCurrent();
      if (context.mounted) await onActions?.call(track, target);
    } catch (e) {
      if (context.mounted && target.isCurrent) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text(collectionFailure(e).message)));
      }
    }
  }

  @override
  Widget build(BuildContext context) => Row(
    children: [
      Expanded(
        child: TrackRow(
          track: track,
          subtitle: [
            track.artist,
            ?subtitle,
          ].where((s) => s.isNotEmpty).join(' · '),
          onPlay: !controller.busy && controller.isCurrent ? onPlay : null,
        ),
      ),
      if (onEnqueue != null && track.playable)
        IconButton(
          tooltip: 'В очередь',
          icon: const Icon(Icons.playlist_add),
          onPressed: controller.busy || !controller.isCurrent
              ? null
              : onEnqueue,
        ),
      if (onActions != null)
        IconButton(
          tooltip: 'Действия с треком',
          icon: const Icon(Icons.more_horiz),
          onPressed: controller.busy || !controller.isCurrent
              ? null
              : () => _actions(context),
        ),
    ],
  );
}

class LyricsSheet extends StatelessWidget {
  const LyricsSheet({super.key, required this.controller});
  final LyricsController controller;
  static Future<void> show(BuildContext context, LyricsController controller) =>
      showModalBottomSheet<void>(
        context: context,
        isScrollControlled: true,
        useSafeArea: true,
        builder: (_) => FractionallySizedBox(
          heightFactor: .94,
          child: LyricsSheet(controller: controller),
        ),
      );
  @override
  Widget build(BuildContext context) => ExtrasFrame(
    controller: controller,
    title: 'Текст песни',
    onMount: () => unawaited(controller.follow(force: true)),
    onRetry: () => unawaited(controller.follow(force: true)),
    contents: (context) {
      final doc = controller.document, lines = controller.lines;
      final activeLine = controller.activeLine;
      return ExtrasContents(
        header: [
          if (controller.track == null)
            const Text('Сейчас ничего не играет')
          else ...[
            Text(
              controller.track!.title,
              style: Theme.of(context).textTheme.headlineSmall,
            ),
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 12),
              child: Text(controller.track!.artist),
            ),
            if (doc != null &&
                lines.isEmpty &&
                (doc.plain?.trim().isEmpty ?? true))
              const Text('Текст песни пока не найден'),
            if (lines.isEmpty && doc?.plain != null)
              SelectableText(
                doc!.plain!,
                style: Theme.of(context).textTheme.bodyLarge,
              ),
            if (lines.isNotEmpty)
              const Text('Нажмите на строку, чтобы перейти к этому моменту.'),
          ],
        ],
        count: lines.length,
        listBuilder: lines.isEmpty
            ? null
            : (itemCount, itemBuilder) => _FollowingLyricsList(
                key: ValueKey(doc),
                itemCount: itemCount,
                itemBuilder: itemBuilder,
                activeItem: activeLine + 1,
              ),
        itemBuilder: (context, index) {
          final line = lines[index], active = index == activeLine;
          return Padding(
            padding: const EdgeInsets.symmetric(vertical: 3),
            child: TextButton(
              style: TextButton.styleFrom(
                alignment: Alignment.centerLeft,
                backgroundColor: active ? MusicColors.primaryContainer : null,
                foregroundColor: active
                    ? MusicColors.onPrimaryContainer
                    : MusicColors.textSecondary,
              ),
              onPressed: controller.busy
                  ? null
                  : () => unawaited(controller.seek(line)),
              child: Semantics(
                selected: active,
                child: Text(
                  line.text.isEmpty ? '♪' : line.text,
                  style: Theme.of(context).textTheme.titleLarge,
                ),
              ),
            ),
          );
        },
      );
    },
  );
}

/// Keeps variable-height lines lazy even when playback seeks beyond the viewport.
class _FollowingLyricsList extends StatefulWidget {
  const _FollowingLyricsList({
    super.key,
    required this.itemCount,
    required this.itemBuilder,
    required this.activeItem,
  });
  final int itemCount, activeItem;
  final IndexedWidgetBuilder itemBuilder;

  @override
  State<_FollowingLyricsList> createState() => _FollowingLyricsListState();
}

class _FollowingLyricsListState extends State<_FollowingLyricsList> {
  final _scroll = ScrollController();
  GlobalKey _activeRow = GlobalKey();
  late int _center = widget.activeItem;
  bool _following = true;

  @override
  void didUpdateWidget(_FollowingLyricsList oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.activeItem == oldWidget.activeItem) return;
    _activeRow = GlobalKey();
    if (_following) _scheduleFollow();
  }

  void _scheduleFollow() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || !_following || !_scroll.hasClients) return;
      final row = _activeRow.currentContext;
      if (row != null) {
        unawaited(
          Scrollable.ensureVisible(
            row,
            alignment: .35,
            duration: MediaQuery.disableAnimationsOf(context)
                ? Duration.zero
                : const Duration(milliseconds: 220),
            curve: Curves.easeOut,
          ),
        );
      } else {
        _scroll.jumpTo(0);
        setState(() => _center = widget.activeItem);
      }
    });
  }

  Widget _item(BuildContext context, int index) {
    final child = widget.itemBuilder(context, index);
    return index == widget.activeItem
        ? KeyedSubtree(key: _activeRow, child: child)
        : child;
  }

  @override
  Widget build(BuildContext context) {
    final centerKey = ValueKey(_center);
    return Column(
      children: [
        Expanded(
          child: NotificationListener<UserScrollNotification>(
            onNotification: (notification) {
              if (notification.depth == 0 &&
                  _following &&
                  notification.direction != ScrollDirection.idle) {
                setState(() => _following = false);
              }
              return false;
            },
            child: CustomScrollView(
              controller: _scroll,
              center: centerKey,
              anchor: _center == 0 ? 0 : .35,
              slivers: [
                if (_center > 0)
                  SliverPadding(
                    padding: const EdgeInsets.symmetric(horizontal: 20),
                    sliver: SliverList.builder(
                      itemCount: _center,
                      itemBuilder: (context, index) =>
                          _item(context, _center - index - 1),
                    ),
                  ),
                SliverPadding(
                  key: centerKey,
                  padding: EdgeInsets.fromLTRB(
                    20,
                    _center == 0 ? 12 : 0,
                    20,
                    32,
                  ),
                  sliver: SliverList.builder(
                    itemCount: widget.itemCount - _center,
                    itemBuilder: (context, index) =>
                        _item(context, _center + index),
                  ),
                ),
              ],
            ),
          ),
        ),
        if (!_following)
          TextButton(
            onPressed: () {
              setState(() => _following = true);
              _scheduleFollow();
            },
            child: const Text('К активной строке'),
          ),
      ],
    );
  }

  @override
  void dispose() {
    _scroll.dispose();
    super.dispose();
  }
}

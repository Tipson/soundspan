import 'dart:async';
import 'dart:typed_data';

import 'package:flutter/material.dart';

import '../../core/model/app_failure.dart';
import '../../design_system/music_controls.dart';
import '../../design_system/tokens.dart';
import '../../playback/resolved_media.dart';
import '../../playback/track_audio_admin.dart';

typedef _SelectedAudio = ({String name, Uint8List bytes});

/// A pending preview lasts until playback finishes or cancellation stops it.
typedef PlayTrackAudioDraft = Future<void> Function(
  String draftId,
  MediaCancellation cancellation,
  ValueChanged<Duration> onPosition,
);

/// Manages the full version of one track captured by the player action.
abstract final class TrackAudioAdminSheet {
  /// Presents the current drafts and publication for the captured account.
  /// [onDispose] can cancel work that belongs to the sheet's lifetime.
  static Future<void> show(
    BuildContext context, {
    required String trackTitle,
    required Future<TrackAudioAdminState> Function() load,
    required Future<({String name, Uint8List bytes})?> Function() pickFile,
    required Future<TrackAudioAdminState> Function(Uint8List) upload,
    required Future<List<SefonTrackCandidate>> Function()? searchSefon,
    required Future<TrackAudioAdminState> Function(String, String?)?
    importSefon,
    required PlayTrackAudioDraft playDraft,
    required Future<TrackAudioAdminState> Function(String) publish,
    required Future<TrackAudioAdminState> Function(String) withdraw,
    required bool Function() isCurrent,
    VoidCallback? onDispose,
  }) => showModalBottomSheet<void>(
    context: context,
    useRootNavigator: true,
    isScrollControlled: true,
    useSafeArea: true,
    requestFocus: true,
    sheetAnimationStyle: MediaQuery.disableAnimationsOf(context)
        ? AnimationStyle.noAnimation
        : const AnimationStyle(
            duration: MusicMotion.standard,
            reverseDuration: MusicMotion.standard,
          ),
    builder: (_) => _TrackAudioAdminBody(
      trackTitle: trackTitle,
      load: load,
      pickFile: pickFile,
      upload: upload,
      searchSefon: searchSefon,
      importSefon: importSefon,
      playDraft: playDraft,
      publish: publish,
      withdraw: withdraw,
      isCurrent: isCurrent,
      onDispose: onDispose,
    ),
  );
}

class _TrackAudioAdminBody extends StatefulWidget {
  const _TrackAudioAdminBody({
    required this.trackTitle,
    required this.load,
    required this.pickFile,
    required this.upload,
    required this.searchSefon,
    required this.importSefon,
    required this.playDraft,
    required this.publish,
    required this.withdraw,
    required this.isCurrent,
    required this.onDispose,
  });

  final String trackTitle;
  final Future<TrackAudioAdminState> Function() load;
  final Future<_SelectedAudio?> Function() pickFile;
  final Future<TrackAudioAdminState> Function(Uint8List) upload;
  final Future<List<SefonTrackCandidate>> Function()? searchSefon;
  final Future<TrackAudioAdminState> Function(String, String?)? importSefon;
  final PlayTrackAudioDraft playDraft;
  final Future<TrackAudioAdminState> Function(String) publish, withdraw;
  final bool Function() isCurrent;
  final VoidCallback? onDispose;

  @override
  State<_TrackAudioAdminBody> createState() => _TrackAudioAdminBodyState();
}

class _TrackAudioAdminBodyState extends State<_TrackAudioAdminBody> {
  static const _invalidFile = 'Выберите непустой MP3 размером до 16 МиБ.';
  static const _adminRequired =
      'Для замены аудио войдите с правами администратора.';
  static const _offline =
      'Отключите офлайн-режим, чтобы управлять версиями трека.';

  TrackAudioAdminState? _versions;
  _SelectedAudio? _file;
  String? _progress, _error;
  List<SefonTrackCandidate>? _sefonCandidates;
  String? _sefonSearchError;
  bool _searchingSefon = false;
  final _draftAnchor = GlobalKey();
  MediaCancellation? _preview;
  int? _previewSeconds;
  late final AppLifecycleListener _lifecycle;

  @override
  void initState() {
    super.initState();
    _lifecycle = AppLifecycleListener(onHide: _stopPreview);
    unawaited(_refresh());
  }

  @override
  void dispose() {
    _lifecycle.dispose();
    widget.onDispose?.call();
    _preview?.cancel();
    super.dispose();
  }

  Future<void> _run<T>(
    String progress,
    Future<T> Function() operation,
    void Function(T result) onResult,
    void Function(Object error) onError,
  ) async {
    if (_progress != null || !_checkSession()) return;
    setState(() {
      _progress = progress;
      _error = null;
    });
    try {
      final result = await operation();
      if (_checkSession()) setState(() => onResult(result));
    } catch (error) {
      if (_checkSession()) setState(() => onError(error));
    } finally {
      if (mounted) setState(() => _progress = null);
    }
  }

  bool _checkSession() {
    if (!mounted) return false;
    if (widget.isCurrent()) return true;
    _preview?.cancel();
    setState(() {
      _versions = null;
      _file = null;
    });
    return false;
  }

  Future<void> _refresh() async {
    await _run(
      'Проверяем версии…',
      widget.load,
      (versions) => _versions = versions,
      (error) => _error = switch (error) {
        AppFailure(statusCode: 404) =>
          'Эта версия сервера не поддерживает замену аудио.',
        AppFailure(statusCode: 401 || 403) => _adminRequired,
        AppFailure(code: 'offline_mode') => _offline,
        _ => 'Не удалось проверить версии трека.',
      },
    );
    if (_versions != null &&
        _sefonCandidates == null &&
        _sefonSearchError == null) {
      unawaited(_searchSefon());
    }
  }

  Future<void> _searchSefon() async {
    final search = widget.searchSefon;
    if (search == null || _searchingSefon || !_checkSession()) return;
    setState(() {
      _searchingSefon = true;
      _sefonSearchError = null;
    });
    try {
      final candidates = await search();
      if (_checkSession()) setState(() => _sefonCandidates = candidates);
    } catch (error) {
      if (!_checkSession()) return;
      setState(() {
        _sefonSearchError = switch (error) {
          AppFailure(statusCode: 401 || 403) => _adminRequired,
          AppFailure(statusCode: 404) =>
            'Эта версия сервера не поддерживает поиск в Sefon.',
          AppFailure(code: 'offline_mode') => _offline,
          _ => 'Не удалось найти записи в Sefon.',
        };
      });
    } finally {
      if (mounted) setState(() => _searchingSefon = false);
    }
  }

  Future<void> _choose() => _run(
    'Выбираем файл…',
    widget.pickFile,
    (file) {
      if (file == null) return;
      if (!file.name.toLowerCase().endsWith('.mp3') ||
          file.bytes.isEmpty ||
          file.bytes.length > TrackAudioAdmin.maxUploadBytes) {
        _file = null;
        _error = _invalidFile;
        return;
      }
      _file = file;
    },
    (error) {
      _file = null;
      _error = error is AppFailure ? error.message : 'Не удалось выбрать файл.';
    },
  );

  Future<void> _change(
    Future<TrackAudioAdminState> Function() operation,
    String progress,
    String failure,
  ) => _run(
    progress,
    () {
      _stopPreview();
      return operation();
    },
    (versions) {
      _versions = versions;
      _file = null;
    },
    (error) {
      _versions = null;
      _file = null;
      _error = switch (error) {
        AppFailure(statusCode: 401 || 403) => _adminRequired,
        AppFailure(code: 'offline_mode') => _offline,
        AppFailure(statusCode: 409) => 'Версия изменилась или файл недоступен. Обновите список. Если черновик недоступен, загрузите MP3 заново.',
        AppFailure(statusCode: 413) => _invalidFile,
        AppFailure(statusCode: 422) =>
          'Не удалось прочитать MP3. Выберите другой файл.',
        _ => '$failure Обновите версии и проверьте результат.',
      };
    },
  );

  Future<void> _importFromSefon(
    Future<TrackAudioAdminState> Function(String, String?) importSefon,
    SefonTrackCandidate candidate,
    String? expectedDraftId,
  ) async {
    await _run(
      'Получаем запись с Sefon…',
      () {
        _stopPreview();
        return importSefon(candidate.url, expectedDraftId);
      },
      (versions) {
        _versions = versions;
        WidgetsBinding.instance.addPostFrameCallback((_) {
          final anchor = _draftAnchor.currentContext;
          if (anchor == null || !widget.isCurrent()) return;
          unawaited(Scrollable.ensureVisible(anchor));
        });
      },
      (error) {
        _error = switch (error) {
          AppFailure(statusCode: 400) =>
            'Эта запись Sefon недоступна для импорта. Выберите другую.',
          AppFailure(statusCode: 401 || 403) => _adminRequired,
          AppFailure(statusCode: 409) =>
            'Черновик изменился. Обновите версии перед повторным импортом.',
          AppFailure(statusCode: 422) =>
            'Запись не подошла по формату, размеру или длительности.',
          AppFailure(statusCode: 429) =>
            'Подождите, пока закончится подготовка другого черновика.',
          AppFailure(statusCode: 504) || AppFailure(code: 'network_timeout') => 'Импорт занял слишком много времени. Обновите версии и проверьте черновик.',
          AppFailure(code: 'offline_mode') => _offline,
          _ => 'Не удалось получить запись с Sefon. Повторите попытку.',
        };
        if (error is AppFailure &&
            (const {401, 403, 409, 504}.contains(error.statusCode) ||
                error.code == 'network_timeout')) {
          _versions = null;
        }
      },
    );
  }

  Future<void> _playPreview(String draftId) async {
    if (_preview != null || !_checkSession()) return;
    final cancellation = MediaCancellation();
    setState(() {
      _preview = cancellation;
      _previewSeconds = null;
      _error = null;
    });
    try {
      await widget.playDraft(draftId, cancellation, (position) {
        if (!mounted || cancellation.isCancelled) return;
        if (position.inSeconds == _previewSeconds) return;
        setState(() => _previewSeconds = position.inSeconds);
      });
    } catch (error) {
      if (!cancellation.isCancelled && _checkSession()) {
        setState(() {
          _error = switch (error) {
            AppFailure(statusCode: 401 || 403) => _adminRequired,
            AppFailure(statusCode: 404) =>
              'Черновик недоступен. Обновите версии и попробуйте снова.',
            AppFailure(code: 'offline_mode') => _offline,
            _ => 'Не удалось прослушать черновик. Попробуйте снова.',
          };
          if (error is AppFailure && error.statusCode == 404) _versions = null;
        });
      }
    } finally {
      if (mounted && identical(_preview, cancellation)) {
        setState(() => _preview = null);
      }
    }
  }

  void _stopPreview() {
    final active = _preview;
    if (active == null || active.isCancelled) return;
    active.cancel();
    setState(() {});
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final active = widget.isCurrent();
    final file = _file;
    final busy = _progress != null;
    final versions = _versions;
    final draft = versions?.draftId;
    final published = versions?.publishedId;
    final importSefon = widget.importSefon;
    final candidates = _sefonCandidates;
    final previewing = _preview != null;
    final previewSeconds = _previewSeconds;

    return SafeArea(
      top: false,
      minimum: EdgeInsets.only(bottom: MediaQuery.viewInsetsOf(context).bottom),
      child: ConstrainedBox(
        constraints: BoxConstraints(
          maxHeight: MediaQuery.sizeOf(context).height * 0.85,
        ),
        child: SingleChildScrollView(
          padding: const EdgeInsets.fromLTRB(20, 8, 20, 24),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            spacing: 12,
            children: [
              Row(
                children: [
                  Expanded(
                    child: Semantics(
                      header: true,
                      child: Text(
                        'Полная версия трека',
                        style: theme.textTheme.titleLarge,
                      ),
                    ),
                  ),
                  MusicIconButton(
                    label: 'Закрыть',
                    icon: Icons.close,
                    onPressed: () => Navigator.of(context).pop(),
                  ),
                ],
              ),
              if (!active)
                Semantics(
                  liveRegion: true,
                  child: const Text('Сеанс завершён.'),
                )
              else ...[
                Text(widget.trackTitle, style: theme.textTheme.titleMedium),
                if (busy) ...[
                  Semantics(liveRegion: true, child: Text(_progress!)),
                  const ExcludeSemantics(child: LinearProgressIndicator()),
                ],
                if (_error != null)
                  Semantics(
                    liveRegion: true,
                    child: Text(
                      _error!,
                      style: TextStyle(color: theme.colorScheme.error),
                    ),
                  ),
                if (versions == null && !busy)
                  MusicButton(label: 'Обновить версии', onPressed: _refresh),
                if (versions != null) ...[
                  Semantics(
                    liveRegion: true,
                    child: Text(
                      published == null
                          ? 'Полная версия не опубликована'
                          : 'Без цензуры · опубликовано',
                    ),
                  ),
                  if (draft != null) ...[
                    Semantics(
                      key: _draftAnchor,
                      liveRegion: true,
                      child: const Text('Черновик готов'),
                    ),
                    if (previewing && !_preview!.isCancelled)
                      Text(
                        previewSeconds == null
                            ? 'Загружаем предпрослушивание…'
                            : 'Предпрослушивание · '
                                  '${previewSeconds ~/ 60}:'
                                  '${(previewSeconds % 60).toString().padLeft(2, '0')}',
                      ),
                    OutlinedButton(
                      onPressed: previewing && _preview!.isCancelled
                          ? null
                          : previewing
                          ? _stopPreview
                          : busy
                          ? null
                          : () => _playPreview(draft),
                      child: Text(
                        previewing
                            ? 'Остановить предпрослушивание'
                            : 'Прослушать черновик',
                      ),
                    ),
                    MusicButton(
                      label: 'Опубликовать для всех',
                      disabledReason: file != null
                          ? 'Загрузите выбранный файл или сбросьте выбор.'
                          : null,
                      onPressed: busy || file != null
                          ? null
                          : () => _change(
                              () => widget.publish(draft),
                              'Публикуем полную версию…',
                              'Не удалось подтвердить публикацию.',
                            ),
                    ),
                  ],
                  if (importSefon != null && widget.searchSefon != null) ...[
                    Semantics(
                      header: true,
                      child: Text(
                        'Записи в Sefon',
                        style: theme.textTheme.titleMedium,
                      ),
                    ),
                    if (_searchingSefon)
                      Semantics(
                        liveRegion: true,
                        child: const Text('Ищем записи в Sefon…'),
                      ),
                    if (_sefonSearchError case final error?) ...[
                      Semantics(liveRegion: true, child: Text(error)),
                      OutlinedButton(
                        onPressed: _searchSefon,
                        child: const Text('Повторить поиск Sefon'),
                      ),
                    ],
                    if (candidates != null && candidates.isEmpty)
                      const Text('В Sefon ничего не найдено.'),
                    if (candidates != null)
                      for (final candidate in candidates)
                        _SefonCandidateButton(
                          candidate: candidate,
                          onPressed: busy || file != null
                              ? null
                              : () => _importFromSefon(
                                  importSefon,
                                  candidate,
                                  draft,
                                ),
                        ),
                  ] else
                    const Text(
                      'Для поиска в Sefon нужна длительность трека до 1 часа.',
                    ),
                  Text(file?.name ?? 'Аудиофайл MP3 до 16 МиБ'),
                  if (file != null)
                    TextButton(
                      onPressed: busy
                          ? null
                          : () => setState(() => _file = null),
                      child: const Text('Сбросить выбор файла'),
                    ),
                  OutlinedButton(
                    onPressed: busy ? null : _choose,
                    child: const Text('Выбрать MP3'),
                  ),
                  MusicButton(
                    label: 'Загрузить черновик',
                    onPressed: busy || file == null
                        ? null
                        : () => _change(
                            () => widget.upload(file.bytes),
                            'Загружаем черновик…',
                            'Не удалось подтвердить загрузку.',
                          ),
                  ),
                  if (published != null)
                    OutlinedButton(
                      onPressed: busy
                          ? null
                          : () => _change(
                              () => widget.withdraw(published),
                              'Снимаем с публикации…',
                              'Не удалось подтвердить снятие с публикации.',
                            ),
                      child: const Text('Снять с публикации'),
                    ),
                ],
              ],
            ],
          ),
        ),
      ),
    );
  }
}

class _SefonCandidateButton extends StatelessWidget {
  const _SefonCandidateButton({
    required this.candidate,
    required this.onPressed,
  });

  final SefonTrackCandidate candidate;
  final VoidCallback? onPressed;

  @override
  Widget build(BuildContext context) {
    final duration = candidate.duration;
    return OutlinedButton(
      onPressed: onPressed,
      style: OutlinedButton.styleFrom(padding: const EdgeInsets.all(12)),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text(candidate.title, style: Theme.of(context).textTheme.titleSmall),
          Text(
            [
              candidate.artist,
              if (duration != null)
                '${duration.inMinutes}:${(duration.inSeconds % 60).toString().padLeft(2, '0')}',
            ].join(' · '),
          ),
          const Text('В черновик'),
        ],
      ),
    );
  }
}

import 'package:flutter/material.dart';

import 'year_recap_model.dart';

export 'year_recap_model.dart';

const _night = Color(0xff171438);
const _lime = Color(0xffe6ff76);
const _coral = Color(0xffffa599);
const _lavender = Color(0xffd5c9ff);

/// Compact entry to the same recap from home, profile, and listening history.
class YearRecapCard extends StatelessWidget {
  const YearRecapCard({super.key, required this.onOpen});

  final VoidCallback onOpen;

  @override
  Widget build(BuildContext context) => Material(
    color: _night,
    borderRadius: BorderRadius.circular(20),
    clipBehavior: Clip.antiAlias,
    child: InkWell(
      onTap: onOpen,
      child: const Padding(
        padding: EdgeInsets.all(16),
        child: Row(
          children: [
            Icon(Icons.auto_awesome, color: _lime, size: 28),
            SizedBox(width: 14),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    'Итоги года',
                    style: TextStyle(
                      color: _lime,
                      fontWeight: FontWeight.w900,
                      fontSize: 20,
                    ),
                  ),
                  Text('Твой год в музыке', style: TextStyle(color: _lavender)),
                ],
              ),
            ),
            Icon(Icons.arrow_forward_rounded, color: _lime),
          ],
        ),
      ),
    ),
  );
}

/// User-driven, silent story. The loader is scoped to the signed-in owner.
class YearRecapScreen extends StatefulWidget {
  const YearRecapScreen({super.key, required this.load, this.currentYear});

  final Future<YearRecap> Function(int year) load;
  final int? currentYear;

  @override
  State<YearRecapScreen> createState() => _YearRecapScreenState();
}

class _YearRecapScreenState extends State<YearRecapScreen> {
  final _pages = PageController();
  late final _latest = widget.currentYear ?? DateTime.now().toUtc().year;
  late int _year = _latest;
  late Future<YearRecap> _report;
  var _page = 0;

  @override
  void initState() {
    super.initState();
    _report = widget.load(_year);
  }

  @override
  void dispose() {
    _pages.dispose();
    super.dispose();
  }

  void _reload(int year) {
    if (_pages.hasClients) _pages.jumpToPage(0);
    setState(() {
      _year = year;
      _page = 0;
      _report = widget.load(year);
    });
  }

  void _go(int index) {
    if (MediaQuery.disableAnimationsOf(context)) {
      _pages.jumpToPage(index);
    } else {
      _pages.animateToPage(
        index,
        duration: const Duration(milliseconds: 320),
        curve: Curves.easeOutCubic,
      );
    }
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    backgroundColor: _night,
    body: SafeArea(
      child: Center(
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 640),
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 8),
            child: Column(
              children: [
                Row(
                  mainAxisAlignment: MainAxisAlignment.spaceBetween,
                  children: [
                    DropdownButton<int>(
                      value: _year,
                      dropdownColor: _night,
                      iconEnabledColor: _lime,
                      style: const TextStyle(
                        color: _lime,
                        fontSize: 18,
                        fontWeight: FontWeight.w700,
                      ),
                      items: [
                        for (var year = _latest; year >= 2000; year--)
                          DropdownMenuItem(value: year, child: Text('$year')),
                      ],
                      onChanged: (year) {
                        if (year != null && year != _year) _reload(year);
                      },
                      selectedItemBuilder: (_) => [
                        for (var year = _latest; year >= 2000; year--)
                          Tooltip(
                            message: 'Выбрать год',
                            child: Center(child: Text('$year')),
                          ),
                      ],
                    ),
                    IconButton(
                      tooltip: 'Закрыть',
                      color: _lime,
                      onPressed: () => Navigator.of(context).maybePop(),
                      icon: const Icon(Icons.close),
                    ),
                  ],
                ),
                Expanded(
                  child: FutureBuilder<YearRecap>(
                    future: _report,
                    builder: (context, snapshot) {
                      if (snapshot.connectionState != ConnectionState.done) {
                        return const Center(
                          child: CircularProgressIndicator(
                            color: _lime,
                            semanticsLabel: 'Загружаем итоги',
                          ),
                        );
                      }
                      if (snapshot.hasError) {
                        return _status(
                          'Не удалось загрузить итоги',
                          action: FilledButton(
                            onPressed: () => _reload(_year),
                            child: const Text('Повторить'),
                          ),
                        );
                      }
                      final recap = snapshot.requireData;
                      if (recap.playCount == 0) {
                        return _status('В этом году нет прослушиваний');
                      }
                      return _story(recap);
                    },
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    ),
  );

  Widget _status(String message, {Widget? action}) => Center(
    child: SingleChildScrollView(
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Text(
            message,
            textAlign: TextAlign.center,
            style: const TextStyle(
              color: _lavender,
              fontSize: 24,
              fontWeight: FontWeight.w800,
            ),
          ),
          if (action != null)
            Padding(padding: const EdgeInsets.only(top: 14), child: action),
        ],
      ),
    ),
  );

  Widget _story(YearRecap recap) {
    final slides = [
      _RecapSlide('ИТОГИ ГОДА', 'Твой год\nв музыке', '${recap.year}', _lime),
      _RecapSlide(
        'ПРОСЛУШИВАНИЯ',
        'Время в музыке',
        recap.measuredPlayCount == 0
            ? '${recap.playCount}'
            : _duration(recap.listenedSeconds),
        _coral,
        description: recap.measuredPlayCount == 0
            ? '${recap.playCount} прослушиваний. Данных о длительности нет.'
            : '${recap.playCount} прослушиваний. Время учтено для ${recap.measuredPlayCount} из ${recap.playCount}.',
      ),
      _RecapSlide(
        'ИСПОЛНИТЕЛИ',
        'Любимые артисты',
        null,
        _lavender,
        ranks: recap.artists,
      ),
      _RecapSlide('ТРЕКИ', 'На повторе', null, _lime, ranks: recap.tracks),
      _RecapSlide(
        'КАТАЛОГИ',
        'Где звучала музыка',
        null,
        _coral,
        ranks: [
          for (final row in recap.sources)
            (
              name: _sourceNames[row.name] ?? row.name,
              detail: row.detail,
              plays: row.plays,
            ),
        ],
      ),
      _RecapSlide(
        'SOUNDSPAN',
        'До встречи\nв музыке',
        '${recap.year}',
        _lavender,
      ),
    ];
    return Column(
      children: [
        Semantics(
          label: 'Слайд ${_page + 1} из ${slides.length}',
          child: Row(
            children: [
              for (var index = 0; index < slides.length; index++)
                Expanded(
                  child: Container(
                    height: 4,
                    margin: const EdgeInsets.symmetric(horizontal: 2),
                    decoration: BoxDecoration(
                      color: index <= _page
                          ? slides[_page].accent
                          : Colors.white24,
                      borderRadius: BorderRadius.circular(4),
                    ),
                  ),
                ),
            ],
          ),
        ),
        const SizedBox(height: 12),
        Expanded(
          child: PageView.builder(
            controller: _pages,
            itemCount: slides.length,
            onPageChanged: (page) => setState(() => _page = page),
            itemBuilder: (_, page) => LayoutBuilder(
              builder: (context, size) => GestureDetector(
                excludeFromSemantics: true,
                behavior: HitTestBehavior.opaque,
                onTapUp: (details) {
                  final back = details.localPosition.dx < size.maxWidth / 2;
                  final target = back ? page - 1 : page + 1;
                  if (target >= 0 && target < slides.length) _go(target);
                },
                child: slides[page],
              ),
            ),
          ),
        ),
        Row(
          children: [
            IconButton(
              tooltip: 'Назад',
              color: _lime,
              disabledColor: Colors.white24,
              onPressed: _page == 0 ? null : () => _go(_page - 1),
              icon: const Icon(Icons.arrow_back_rounded),
            ),
            const Spacer(),
            if (_page == slides.length - 1)
              TextButton(
                style: TextButton.styleFrom(foregroundColor: _lime),
                onPressed: () => _go(0),
                child: const Text('Смотреть снова'),
              )
            else
              IconButton(
                tooltip: 'Далее',
                color: _lime,
                onPressed: () => _go(_page + 1),
                icon: const Icon(Icons.arrow_forward_rounded),
              ),
          ],
        ),
      ],
    );
  }
}

String _duration(num seconds) {
  final whole = seconds.floor();
  if (whole < 60) return '$whole с';
  final minutes = whole ~/ 60;
  if (minutes < 60) return '$minutes мин';
  return '${minutes ~/ 60} ч ${minutes % 60} мин';
}

const _sourceNames = {
  'library': 'Медиатека',
  'federated': 'Подключённые серверы',
  'tidal': 'TIDAL',
  'youtube': 'YouTube',
  'vk': 'VK Музыка',
  'yandex': 'Яндекс Музыка',
};

class _RecapSlide extends StatelessWidget {
  const _RecapSlide(
    this.label,
    this.title,
    this.feature,
    this.accent, {
    this.description,
    this.ranks,
  });

  final String label, title;
  final String? feature, description;
  final Color accent;
  final List<RecapRank>? ranks;

  @override
  Widget build(BuildContext context) => ClipRRect(
    borderRadius: BorderRadius.circular(24),
    child: Stack(
      fit: StackFit.expand,
      children: [
        DecoratedBox(
          decoration: BoxDecoration(
            gradient: LinearGradient(
              begin: Alignment.topLeft,
              end: Alignment.bottomRight,
              colors: [
                Color.alphaBlend(accent.withValues(alpha: .13), _night),
                _night,
              ],
            ),
          ),
        ),
        Positioned(
          top: -38,
          right: -52,
          child: IgnorePointer(
            child: Transform.rotate(
              angle: -.38,
              child: Icon(
                Icons.blur_circular_rounded,
                size: 208,
                color: accent.withValues(alpha: .18),
              ),
            ),
          ),
        ),
        ListView(
          padding: const EdgeInsets.fromLTRB(17, 26, 17, 18),
          children: [
            Text(
              label,
              style: TextStyle(
                color: accent,
                fontSize: 12,
                letterSpacing: 2.4,
                fontWeight: FontWeight.w800,
              ),
            ),
            const SizedBox(height: 12),
            Semantics(
              header: true,
              child: Text(
                title,
                style: const TextStyle(
                  color: Colors.white,
                  fontSize: 37,
                  height: 1.02,
                  fontWeight: FontWeight.w900,
                  letterSpacing: -1.6,
                ),
              ),
            ),
            if (feature != null) ...[
              const SizedBox(height: 24),
              Text(
                feature!,
                style: TextStyle(
                  color: accent,
                  fontSize: 52,
                  height: 1,
                  fontWeight: FontWeight.w900,
                  letterSpacing: -2,
                ),
              ),
            ],
            if (description != null) ...[
              const SizedBox(height: 16),
              Text(
                description!,
                style: const TextStyle(color: Colors.white, fontSize: 16),
              ),
            ],
            if (ranks case final rows?) ...[
              const SizedBox(height: 12),
              if (rows.isEmpty)
                const Text(
                  'Данных пока нет',
                  style: TextStyle(color: Colors.white),
                ),
              for (final (index, row) in rows.indexed)
                Container(
                  padding: const EdgeInsets.symmetric(vertical: 10),
                  decoration: const BoxDecoration(
                    border: Border(bottom: BorderSide(color: Colors.white24)),
                  ),
                  child: Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        '${index + 1}'.padLeft(2, '0'),
                        style: TextStyle(
                          color: accent,
                          fontWeight: FontWeight.w800,
                        ),
                      ),
                      const SizedBox(width: 8),
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(
                              row.name,
                              style: TextStyle(
                                color: index == 0 ? accent : Colors.white,
                                fontSize: index == 0 ? 21 : 16,
                                fontWeight: FontWeight.w800,
                              ),
                            ),
                            if (row.detail case final detail?)
                              Text(
                                detail,
                                style: const TextStyle(color: _lavender),
                              ),
                          ],
                        ),
                      ),
                      const SizedBox(width: 8),
                      Semantics(
                        label: '${row.plays} прослушиваний',
                        excludeSemantics: true,
                        child: Text(
                          '${row.plays}',
                          style: const TextStyle(color: _lavender),
                        ),
                      ),
                    ],
                  ),
                ),
            ],
          ],
        ),
      ],
    ),
  );
}

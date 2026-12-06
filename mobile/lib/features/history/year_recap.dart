import 'dart:math' as math;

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
  Widget build(BuildContext context) => Semantics(
    container: true,
    button: true,
    excludeSemantics: true,
    label: 'Итоги года\nТвой год в музыке',
    onTap: onOpen,
    child: Material(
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
                    Text(
                      'Твой год в музыке',
                      style: TextStyle(color: _lavender),
                    ),
                  ],
                ),
              ),
              Icon(Icons.arrow_forward_rounded, color: _lime),
            ],
          ),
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
      _RecapSlide(
        'ИТОГИ ГОДА',
        'Твой год\nв музыке',
        '${recap.playCount}',
        _lime,
        description: _playNoun(recap.playCount),
        art: _RecapArt.vinyl,
      ),
      _RecapSlide(
        'ПРОСЛУШИВАНИЯ',
        'Время в музыке',
        recap.measuredPlayCount == 0
            ? '${recap.playCount}'
            : _duration(recap.listenedSeconds),
        _coral,
        art: _RecapArt.waveform,
        description: recap.measuredPlayCount == 0
            ? '${recap.playCount} ${_playNoun(recap.playCount)}. Данных о длительности нет.'
            : '${recap.playCount} ${_playNoun(recap.playCount)}. Время учтено для ${recap.measuredPlayCount} из ${recap.playCount}.',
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
              detail: switch (row.listenedSeconds) {
                final seconds? when seconds > 0 => _duration(seconds),
                _ => null,
              },
              listenedSeconds: row.listenedSeconds,
              plays: row.plays,
            ),
        ],
      ),
      _RecapSlide(
        'SOUNDSPAN',
        'До встречи\nв музыке',
        null,
        _lavender,
        description: recap.artists.isEmpty
            ? '${recap.playCount} ${_playNoun(recap.playCount)} за год'
            : 'На первом месте — ${recap.artists.first.name}',
        art: _RecapArt.orbits,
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
    this.art,
  });

  final String label, title;
  final String? feature, description;
  final Color accent;
  final List<RecapRank>? ranks;
  final _RecapArt? art;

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
            if (art case final artwork?)
              Center(
                child: ConstrainedBox(
                  constraints: const BoxConstraints(maxWidth: 380),
                  child: AspectRatio(
                    aspectRatio: 1.08,
                    child: CustomPaint(painter: _RecapArtwork(artwork, accent)),
                  ),
                ),
              ),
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
                        label: '${row.plays} ${_playNoun(row.plays)}',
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

String _playNoun(int count) {
  final lastTwo = count % 100;
  if (lastTwo >= 11 && lastTwo <= 14) return 'прослушиваний';
  return switch (count % 10) {
    1 => 'прослушивание',
    2 || 3 || 4 => 'прослушивания',
    _ => 'прослушиваний',
  };
}

enum _RecapArt { vinyl, waveform, orbits }

class _RecapArtwork extends CustomPainter {
  const _RecapArtwork(this.art, this.accent);

  final _RecapArt art;
  final Color accent;

  @override
  void paint(Canvas canvas, Size size) {
    final scale = size.shortestSide / 200;
    canvas.translate(size.width / 2, size.height / 2);
    canvas.scale(scale);
    final ink = Paint()..isAntiAlias = true;
    switch (art) {
      case _RecapArt.vinyl:
        const center = Offset(8, 2);
        canvas.drawCircle(center, 74, ink..color = const Color(0xff211d47));
        ink
          ..style = PaintingStyle.stroke
          ..strokeWidth = 1.1;
        for (var groove = 26; groove <= 74; groove += 4) {
          canvas.drawCircle(
            center,
            groove.toDouble(),
            ink..color = accent.withValues(alpha: .36),
          );
        }
        canvas.drawArc(
          Rect.fromCircle(center: center, radius: 76),
          .22,
          2.8,
          false,
          ink
            ..color = accent
            ..strokeWidth = 4,
        );
        canvas.drawOval(
          Rect.fromCenter(center: center, width: 184, height: 54),
          ink
            ..color = _coral
            ..strokeWidth = 1.4,
        );
        ink.style = PaintingStyle.fill;
        canvas.drawCircle(center, 22, ink..color = accent);
        canvas.drawCircle(center, 3, ink..color = _night);
        _spark(canvas, const Offset(-80, -42), 8, _coral);
        _spark(canvas, const Offset(80, 46), 10, accent);
      case _RecapArt.waveform:
        ink.strokeCap = StrokeCap.round;
        for (var bar = 0; bar < 25; bar++) {
          final x = (bar - 12) * 7.0;
          final wave = math.sin(bar * 1.4).abs();
          final height = (10 + 64 * wave) * (1 - (x.abs() / 120));
          final color = bar.isEven ? accent : _lavender;
          canvas.drawLine(
            Offset(x, -height),
            Offset(x, height),
            ink
              ..color = color.withValues(alpha: .9)
              ..strokeWidth = 3.5,
          );
        }
        _spark(canvas, const Offset(66, -53), 10, _lime);
        _spark(canvas, const Offset(-62, 54), 7, accent);
      case _RecapArt.orbits:
        ink
          ..style = PaintingStyle.stroke
          ..strokeWidth = 1.4;
        for (var orbit = 0; orbit < 8; orbit++) {
          canvas.save();
          canvas.rotate(orbit * math.pi / 8);
          canvas.drawOval(
            Rect.fromCenter(center: Offset.zero, width: 174, height: 52),
            ink
              ..color = (orbit.isEven ? accent : _coral).withValues(alpha: .65),
          );
          canvas.restore();
        }
        _spark(canvas, Offset.zero, 24, _lime);
        _spark(canvas, const Offset(-64, 51), 8, accent);
        _spark(canvas, const Offset(73, -45), 10, _coral);
    }
  }

  void _spark(Canvas canvas, Offset center, double radius, Color color) {
    final path = Path()
      ..moveTo(center.dx, center.dy - radius)
      ..quadraticBezierTo(
        center.dx + 2,
        center.dy - 2,
        center.dx + radius,
        center.dy,
      )
      ..quadraticBezierTo(
        center.dx + 2,
        center.dy + 2,
        center.dx,
        center.dy + radius,
      )
      ..quadraticBezierTo(
        center.dx - 2,
        center.dy + 2,
        center.dx - radius,
        center.dy,
      )
      ..quadraticBezierTo(
        center.dx - 2,
        center.dy - 2,
        center.dx,
        center.dy - radius,
      )
      ..close();
    canvas.drawPath(path, Paint()..color = color);
  }

  @override
  bool shouldRepaint(_RecapArtwork oldDelegate) =>
      art != oldDelegate.art || accent != oldDelegate.accent;
}

import '../library/library_models.dart';

typedef RecapRank = ({
  String name,
  String? detail,
  int plays,
  num? listenedSeconds,
});

/// Account listening report for a UTC calendar year.
class YearRecap {
  YearRecap.fromJson(Map<String, Object?> json)
    : year = collectionCount(json['year']),
      playCount = collectionCount(json['playCount']),
      measuredPlayCount = collectionCount(json['measuredPlayCount']),
      listenedSeconds = _seconds(json['listenedSeconds']),
      artists = _rank(json['topArtists'], 'name'),
      tracks = _rank(json['topTracks'], 'title', detail: 'artist'),
      sources = _rank(json['sources'], 'source');

  final int year, playCount, measuredPlayCount;
  final num listenedSeconds;
  final List<RecapRank> artists, tracks, sources;

  static num _seconds(Object? value) {
    if (value is num && value.isFinite && value >= 0) return value;
    throw const FormatException('Invalid recap duration');
  }

  static List<RecapRank> _rank(Object? value, String name, {String? detail}) =>
      List.unmodifiable(
        collectionList(value).map((raw) {
          final row = collectionObject(raw);
          return (
            name: collectionString(row[name]),
            detail: detail == null ? null : row[detail] as String?,
            plays: collectionCount(row['plays']),
            listenedSeconds: row['listenedSeconds'] == null
                ? null
                : _seconds(row['listenedSeconds']),
          );
        }),
      );
}

import 'dart:math';

String newDiagnosticId() {
  final rng = Random.secure();
  final bytes = List<int>.generate(16, (_) => rng.nextInt(256));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  String h(int i) => bytes[i].toRadixString(16).padLeft(2, '0');
  return '${h(0)}${h(1)}${h(2)}${h(3)}-'
      '${h(4)}${h(5)}-'
      '${h(6)}${h(7)}-'
      '${h(8)}${h(9)}-'
      '${h(10)}${h(11)}${h(12)}${h(13)}${h(14)}${h(15)}';
}

/// Closed projection for both live events and untrusted persisted rows.
final class PreloadFailure {
  PreloadFailure._(this.fields);
  final Map<String, Object?> fields;
  String get reason => fields['reason'] as String;

  static final _id = RegExp(
    r'^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
    caseSensitive: false,
  );
  static PreloadFailure? tryParse(Object? data) {
    if (data is! Map<String, Object?>) return null;
    final time = data['elapsedMs'];
    final status = data['httpStatus'];
    final id = data['correlation'];
    if (data.length != (status == null ? 5 : 6) ||
        !const {'probe', 'resolve', 'prefix', 'engine'}.contains(data['phase']) ||
        !const {'vk', 'yandex', 'library', 'ytmusic'}.contains(data['source']) ||
        !const {'timeout', 'http', 'invalid', 'network', 'unavailable'}
            .contains(data['reason']) ||
        time is! int || time < 0 || time > 600000 ||
        id is! String || !_id.hasMatch(id) ||
        (status != null && (status is! int || status < 100 || status > 599))) {
      return null;
    }
    return PreloadFailure._(Map.unmodifiable(data));
  }
}

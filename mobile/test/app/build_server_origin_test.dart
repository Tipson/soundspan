import 'package:flutter_test/flutter_test.dart';
import 'package:soundspan/app/app_environment.dart';

void main() {
  test('the build sets the default server shown on first sign-in', () {
    const expected = String.fromEnvironment(
      'SOUNDSPAN_TEST_EXPECTED_SERVER_URL',
      defaultValue: 'https://music.agentik007.ru',
    );
    expect(buildDefaultServerOrigin(), Uri.parse(expected));
  });
}

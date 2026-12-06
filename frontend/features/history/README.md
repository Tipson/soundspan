# Listening history

The home page, settings profile, and listening history open the same silent
annual recap. Listeners can switch years in the recap and browse slides with
the progress controls, arrow keys, or a horizontal swipe.

The recap uses the private `GET /api/plays/year-recap` endpoint. The report
covers an account's music plays in a UTC calendar year. Tracks and artists
are ranked by play count. Listening time includes only plays with measured
duration.

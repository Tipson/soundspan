"""Tests for choosing the canonical audio in a YouTube Music album."""

from __future__ import annotations

from typing import Any
from unittest.mock import Mock

import pytest
from httpx import AsyncClient


@pytest.mark.anyio
@pytest.mark.parametrize(
    ("user_id", "candidate_changes", "want_audio"),
    [
        ("__public__", {}, True),
        ("u1", {}, True),
        ("__public__", {"duration_seconds": 287}, False),
        ("__public__", {"title": "Мацай"}, False),
        ("__public__", {"isExplicit": False}, False),
        ("__public__", {"album": {"id": "MPREb_other"}}, False),
        ("__public__", {"artists": [{"id": "UC_other"}]}, False),
        ("__public__", {"isAvailable": False}, False),
        ("__public__", None, False),
    ],
)
async def test_album_music_video_uses_exact_official_audio(
    client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    user_id: str,
    candidate_changes: dict[str, Any] | None,
    want_audio: bool,
) -> None:
    """The audio playlist replaces a video only when the album recording matches."""
    import app

    browse_id = "MPREb_4vTy8GyeL0J"
    playlist_id = "OLAK5uy_l7bZr9pLNck4zUj19-wjwDz-awrwoLBuQ"
    title = "Мацай (feat. Тони Раут)"
    artist = {"name": "2rbina 2rista", "id": "UCvIPlxx_Fp-K2a0wkRACmkA"}
    clip = {
        "videoId": "ATbo7EDecak",
        "videoType": "MUSIC_VIDEO_TYPE_OMV",
        "title": title,
        "artists": [artist],
        "duration": "4:22",
        "duration_seconds": 262,
        "isExplicit": True,
        "trackNumber": 2,
    }
    audio = {
        **clip,
        "videoId": "qixOvRQvIi0",
        "videoType": "MUSIC_VIDEO_TYPE_ATV",
        "album": {"id": browse_id, "name": "Fuckality"},
        "isAvailable": True,
        **(candidate_changes or {}),
    }
    first = {
        "videoId": "zdnVLX6zZe0",
        "videoType": "MUSIC_VIDEO_TYPE_ATV",
        "title": "Fuckality",
        "trackNumber": 1,
    }
    provider = Mock()
    provider.get_album.return_value = {
        "title": "Fuckality",
        "artists": [artist],
        "audioPlaylistId": playlist_id,
        "tracks": [first, clip],
    }
    provider.get_playlist.return_value = {"id": playlist_id, "tracks": [first, audio]}
    if candidate_changes is None:
        provider.get_playlist.side_effect = TimeoutError
    monkeypatch.setattr(app, "_get_public_ytmusic", lambda *_args: provider)
    monkeypatch.setattr(
        app, "_run_ytmusic_with_auth_retry", lambda *_args, func, **_kw: func(provider)
    )

    response = await client.get(f"/album/{browse_id}?user_id={user_id}")

    assert response.status_code == 200
    tracks = response.json()["tracks"]
    assert tracks[0]["videoId"] == first["videoId"]
    assert tracks[1]["videoId"] == ("qixOvRQvIi0" if want_audio else clip["videoId"])
    assert (tracks[1]["title"], tracks[1]["duration_seconds"], tracks[1]["trackNumber"]) == (
        title,
        262,
        2,
    )
    provider.get_playlist.assert_called_once_with(playlist_id, limit=2)

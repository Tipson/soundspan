"""Operator-only settings and hard resource ceilings for the compute process."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from typing import Literal, cast

from contract import MAX_DURATION_SECONDS

from services.common.environment import env_int

Profile = Literal["cpu-small-int8", "gpu-medium-fp16"]


@dataclass(frozen=True, slots=True)
class Settings:
    """The HTTP caller cannot select paths, binaries, quotas or model profiles."""

    library: Path = Path("/music")
    track_audio: Path | None = None
    ffmpeg: str = "ffmpeg"
    max_duration_seconds: int = 900
    concurrency: int = 1
    max_active_jobs: int = 4
    max_terminal_jobs: int = 16
    result_ttl_seconds: int = 1200
    model_path: Path | None = None
    asr_profile: Profile = "cpu-small-int8"

    def __post_init__(self) -> None:
        if not (
            self.library.is_absolute()
            and (self.track_audio is None or self.track_audio.is_absolute())
            and (self.model_path is None or self.model_path.is_absolute())
            and 1 <= self.max_duration_seconds <= MAX_DURATION_SECONDS
            and 1 <= self.concurrency <= 2
            and self.concurrency <= self.max_active_jobs <= 8
            and 1 <= self.max_terminal_jobs <= 16
            and 1 <= self.result_ttl_seconds <= 1200
            and self.asr_profile in {"cpu-small-int8", "gpu-medium-fp16"}
        ):
            raise ValueError("Invalid analyzer configuration")

    @classmethod
    def from_env(cls) -> Settings:
        """Load limits at app construction, not from a submitted job."""
        draft = os.environ.get("CENSORSHIP_TRACK_AUDIO_PATH")
        model = os.environ.get("CENSORSHIP_MODEL_PATH")
        return cls(
            library=Path(os.environ.get("MUSIC_PATH", "/music")),
            track_audio=Path(draft) if draft else None,
            ffmpeg=os.environ.get("CENSORSHIP_FFMPEG_PATH", "ffmpeg"),
            max_duration_seconds=env_int("CENSORSHIP_MAX_DURATION_SECONDS", 900),
            concurrency=env_int("CENSORSHIP_WORKER_CONCURRENCY", 1),
            model_path=Path(model) if model else None,
            asr_profile=cast(Profile, os.environ.get("CENSORSHIP_ASR_PROFILE", "cpu-small-int8")),
        )

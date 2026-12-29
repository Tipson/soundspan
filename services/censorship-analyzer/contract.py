"""Versioned compute-only DTOs; no database or externally supplied paths."""

from __future__ import annotations

import unicodedata
from typing import Annotated, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    field_validator,
    model_validator,
)

MAX_DURATION_SECONDS = 1800
Stage = Literal["prepare", "quick", "asr", "compare", "preview"]
ErrorCode = Literal[
    "CANCELLED",
    "INPUT_UNAVAILABLE",
    "INVALID_MEDIA",
    "SIZE_LIMIT",
    "DURATION_LIMIT",
    "STALE_INPUT",
    "DECODE_TIMEOUT",
    "COMPARE_TIMEOUT",
    "ASR_TIMEOUT",
    "PREVIEW_TIMEOUT",
    "INVALID_WINDOW",
    "ANALYZER_UNAVAILABLE",
    "MODEL_ERROR",
    "COMPUTE_ERROR",
]
Revision = Annotated[
    str, StringConstraints(pattern=r"^sha256:[0-9a-f]{64}$", min_length=71, max_length=71)
]
Token = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9_-]+$", min_length=1, max_length=128)]


class Contract(BaseModel):
    """Strict schema shared by all request/result variants."""

    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)


class Locator(Contract):
    """A root-relative local locator; a null revision is only valid for prepare."""

    root: Literal["library", "track_audio"]
    relativePath: Annotated[str, StringConstraints(min_length=1, max_length=2048)]
    audioRevision: Revision | None

    @field_validator("relativePath")
    @classmethod
    def relative_segments(cls, path: str) -> str:
        """Reject separators/encodings that could change the path's interpretation."""
        if (
            any(x in path for x in ("\\", ":", "%"))
            or any(unicodedata.category(x) in {"Cc", "Cs"} for x in path)
            or any(p in {"", ".", ".."} or len(p.encode("utf-8")) > 255 for p in path.split("/"))
            or len(path.split("/")) > 64
        ):
            raise ValueError("Invalid locator")
        return path


class EmptySettings(Contract):
    """Stages without caller-controlled tuning."""


class PreviewSettings(Contract):
    """One exact, half-open window on the selected input's time axis."""

    startMs: Annotated[int, Field(ge=0, le=MAX_DURATION_SECONDS * 1000)]
    endMs: Annotated[int, Field(gt=0, le=MAX_DURATION_SECONDS * 1000)]

    @model_validator(mode="after")
    def valid_window(self) -> PreviewSettings:
        """An authorized preview still has a hard clip-length cap."""
        if not 0 < self.endMs - self.startMs <= 30_000:
            raise ValueError("Invalid preview window")
        return self


class JobRequest(Contract):
    """Exactly one SQL lease and compute stage; not the public/admin API."""

    runId: Token
    stage: Stage
    leaseToken: Token
    algorithmVersion: Literal["rules-v1"]
    subject: Locator
    references: Annotated[list[Locator], Field(max_length=2)]
    settings: EmptySettings | PreviewSettings

    @model_validator(mode="after")
    def valid_stage(self) -> JobRequest:
        """Do not accept locators or settings a stage would silently ignore."""
        if (self.stage == "compare") != bool(self.references):
            raise ValueError("Invalid reference count")
        if (self.stage == "preview") != isinstance(self.settings, PreviewSettings):
            raise ValueError("Invalid settings")
        if (self.stage != "prepare" and self.subject.audioRevision is None) or any(
            ref.audioRevision is None for ref in self.references
        ):
            raise ValueError("Missing revision")
        return self


class Result(Contract):
    """Internal result envelope, deliberately separate from product verdicts."""

    schemaVersion: Literal[1] = 1


class PrepareResult(Result):
    """Calculated primary encoded-stream revision and decoded duration."""

    stage: Literal["prepare"] = "prepare"
    audioRevision: Revision
    durationMs: int


class Event(Contract):
    """A localizable observation, not a probability or confirmed censorship."""

    kind: Literal["BLEEP", "MUTE_MIX", "MASK_OR_VOCAL_MUTE", "CUT_OR_INSERT", "VERSION_DIFFERENCE"]
    startMs: int
    endMs: int
    uncertaintyMs: int
    strength: Literal[1] | Annotated[float, Field(ge=0.5, le=0.5)]
    reasonCode: str
    measurements: dict[str, int | float]


class QuickResult(Result):
    """Full-file DSP candidates and basic measurement coverage."""

    stage: Literal["quick"] = "quick"
    durationMs: int
    events: list[Event]


class Anchor(Contract):
    """An independently matched point on both decoded time axes."""

    targetMs: int
    referenceMs: int
    similarity: float


class Mapping(Contract):
    """Applicable target domain of one fitted affine segment."""

    startMs: int
    endMs: int
    drift: float
    offsetMs: int


class ComparedEvent(Event):
    """An undirected difference with independent reference time bounds."""

    kind: Literal["VERSION_DIFFERENCE"] = "VERSION_DIFFERENCE"
    referenceStartMs: int
    referenceEndMs: int


class Comparison(Contract):
    """Evidence for precisely one reference, in request order."""

    referenceIndex: int
    referenceDurationMs: int
    identity: Literal["metadata_only", "corroborated_audio"] = "metadata_only"
    alignedMs: int = 0
    anchors: list[Anchor] = Field(default_factory=list)
    drift: float | None = None
    offsetMs: int | None = None
    medianErrorMs: int | None = None
    mapping: list[Mapping] = Field(default_factory=list)
    events: list[ComparedEvent] = Field(default_factory=list)


class CompareResult(Result):
    """One or two bounded comparisons against actual supplied audio."""

    stage: Literal["compare"] = "compare"
    durationMs: int
    comparisons: list[Comparison]


class Word(Contract):
    """A model word on the untrimmed source clock (internal only)."""

    startMs: int
    endMs: int
    text: str
    probability: float
    segmentIndex: int


class Segment(Contract):
    """Quality diagnostics for one ASR segment, not a censorship signal."""

    startMs: int
    endMs: int
    avgLogProb: float
    medianWordProbability: float | None
    reliable: bool


class AsrResult(Result):
    """Original-clock ASR or an explicit optional-model deferral."""

    stage: Literal["asr"] = "asr"
    durationMs: int | None
    status: Literal["ready", "deferred"]
    reasonCode: Literal["MODEL_UNAVAILABLE"] | None = None
    words: list[Word] = Field(default_factory=list)
    segments: list[Segment] = Field(default_factory=list)
    language: str | None = None
    languageProbability: float | None = None
    modelVersion: str | None = None


class PreviewResult(Result):
    """Identity and original-clock interval of a transient MP3."""

    stage: Literal["preview"] = "preview"
    startMs: int
    endMs: int
    mediaKey: str


JobResult = PrepareResult | QuickResult | CompareResult | AsrResult | PreviewResult


class JobStatus(Contract):
    """Bounded ephemeral status owned by the sidecar, not the SQL state."""

    jobId: str
    state: Literal["queued", "running", "done", "error"]
    result: JobResult | None = None
    errorCode: ErrorCode | None = None


class ComputeError(Exception):
    """Controlled failure whose stable code is the only value moved over HTTP."""

    def __init__(self, code: ErrorCode) -> None:
        super().__init__(code)
        self.code = code

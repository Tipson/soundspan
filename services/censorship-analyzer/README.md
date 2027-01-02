# Censorship analyzer sidecar

This optional, internal FastAPI sidecar computes evidence from authorized local
audio. The backend owns durable state, retry policy and reviewer decisions. Run
one HTTP process per backend analyzer endpoint: its bounded job registry is
in-memory, and an evicted job or restart requires resubmission by the backend.

## Runtime and builds

Build using the repository root as context:

```bash
docker build -f services/censorship-analyzer/Dockerfile -t soundspan-censorship-analyzer .
```

The container runs as UID/GID 1000, binds port 8000, and needs read-only media
mounts. Do not publish the port. Configure `MUSIC_PATH` (default `/music`),
optional `CENSORSHIP_TRACK_AUDIO_PATH` (disabled when absent) and the shared
`INTERNAL_API_SECRET`. `/health` is liveness; `/ready` and all compute APIs
require the `x-internal-secret` header. `/ready` returns 503 when DSP is not
ready; optional ASR does not gate DSP readiness.

Outside Docker, install `requirements.lock` with `--require-hashes` in a Python
3.12 venv and provide FFmpeg 7+ with the `fd` protocol and `libmp3lame`; optionally
set `CENSORSHIP_FFMPEG_PATH` to an operator-controlled binary. Run this loopback
command from the repository root with the venv active:

```bash
PYTHONPATH="$PWD:$PWD/services/censorship-analyzer" \
  python -m uvicorn app:create_app --factory --host 127.0.0.1 --port 8000 \
  --workers 1 --ws none --no-access-log --limit-concurrency 32
```

For tests, install `requirements-test.txt` in the venv and run
`python -m pytest services/censorship-analyzer/tests -q` from the repository
root. `CENSORSHIP_TEST_FFMPEG` can point at the FFmpeg binary used by the real
media tests. Fixtures are deterministic synthetic signals and text, not songs.

Typecheck the runtime with `python -m mypy --config-file
services/censorship-analyzer/mypy.ini services/censorship-analyzer` after installing
`services/requirements-quality.txt` in that environment. Keep this pass separate
from the other standalone sidecars: their top-level module names overlap and
the analyzer uses its own NumPy type definitions. The configuration retains
strict checks and targets the Linux Python runtime.

## Optional offline ASR

Build with `--build-arg CENSORSHIP_INSTALL_ASR=1` (or install
`requirements-asr.lock` in the local venv) to add inference dependencies. The
default image is DSP-only. Neither image downloads Whisper weights. The checked-in
[model manifest](models.lock.json) is copied to
`/app/services/censorship-analyzer/models.lock.json` and defines the repository,
immutable snapshot revision, file sizes and SHA-256 digests per profile.

On a provisioning machine, obtain the selected pinned snapshot and copy only
its four listed files into a dedicated model directory as ordinary files, not
symlinks. Verify all four digests against the manifest and mount the directory
read-only, e.g. at `/models/whisper`. Set `CENSORSHIP_MODEL_PATH=/models/whisper`
and `CENSORSHIP_ASR_PROFILE=cpu-small-int8` (default), or provision a compatible
CUDA/cuDNN runtime separately before selecting `gpu-medium-fp16`. The model
path is the directory of model files, **not** the manifest path. Readiness
checks package presence and local file sizes; the isolated inference process
verifies SHA-256 before model loading, with network model retrieval disabled.
Missing dependencies or an incomplete snapshot defer ASR with `MODEL_UNAVAILABLE`;
a checksum mismatch during inference is `MODEL_ERROR`. A mounted profile or
an `available` readiness field is not an inference benchmark or a GPU check.

## HTTP contract and limits

- `POST /v1/jobs` accepts `{runId,stage,leaseToken,algorithmVersion,subject,references,settings}`
  up to 16 KiB, and returns `202 {jobId}`. The idempotency key consists of
  `runId`, `stage` and `leaseToken`; reusing it for different inputs gives 409.
  A locator is `{root,relativePath,audioRevision}` with root `library` or
  `track_audio`. No absolute request paths, URLs or symlinks are accepted.
- `GET /v1/jobs/{jobId}` returns `{jobId,state}` plus `result` when `done` or
  `errorCode` when `error`; other states are `queued` and `running`. Done
  results have `schemaVersion: 1` and `stage`. `DELETE /v1/jobs/{jobId}` requests
  best-effort cancellation. Preview clips are available from the authenticated
  `GET /v1/jobs/{jobId}/media`; MP3 output is capped and never stored on disk.
- `prepare` returns the first encoded audio stream's `sha256:…` FFmpeg
  `streamhash` as `audioRevision`, and decoded `durationMs`. Later stages
  recheck byte identity. `quick` returns acoustic candidate events; `asr`
  returns original-clock words/quality or an explicit `deferred` result.
  `compare` accepts one or two local references and returns, for each,
  `referenceIndex`, `referenceDurationMs`, `anchors[]`, `mapping[]`, and
  evidence. The fitted map is `tReference = drift × tTarget + offsetMs`;
  boundaries are in milliseconds. Differences do not establish which version
  was edited. The prototype withholds unsupported multi-cut matches.
- Inputs above 256 MiB are rejected. The default duration limit is 900 s and
  `CENSORSHIP_MAX_DURATION_SECONDS` may not exceed 1800 s. The PCM byte cap
  rejects (rather than truncates) over-duration input. Stage deadlines and
  output caps apply independently. PCM, clips and job records use bounded
  transient memory; there is no durable sidecar cache in this implementation.
- `CENSORSHIP_WORKER_CONCURRENCY` defaults to 1 and can be set to 2; total
  active and queued jobs default to four, after which requests get 429 and
  `Retry-After`. Keep concurrency at 1 until memory has been measured on the
  target host. At the hard duration cap a single stereo decode can contain
  about 330 MiB of float PCM, before a comparison reference, work arrays or
  ASR are counted. The upper concurrency bound is not a memory guarantee.

# GitHub CI repair

## Observed failures

On source commit `5a0773fc`, Security Scanning, Quality Visibility and Core User
Journeys failed. Image Builds, CodeQL, Compose Config Check and Dependency Graph
completed successfully. These are source verification results, not deployments.

## Corrections

- Secret scanning allows only three exact, anchored UUID fixtures used as
  idempotency keys. Authentication keys and files are not excluded.
- Device-link tests freeze their fixture clock and restore it after each test;
  expired codes and concurrent claims retain their assertions.
- Browser fixtures model listen attribution and the administrator's download
  status requests. Unknown requests still fail; authentication and offline
  checks remain active, including for no-content responses.
- The standalone censorship analyzer has a mandatory isolated strict Mypy pass
  targeting its Linux/Python environment. Other sidecar checks retain their
  existing coverage.
- Transformers is updated to the audited fixed version with regenerated hash
  locks. HTTPX is a direct runtime dependency because shared server helpers use
  it independently of the Hugging Face client's transitive dependencies.
- The DCLAP image checks HTTP server imports and offline tokenization as its
  runtime user. Tokenizer assets, model pins and NumPy/ONNX/librosa versions are
  preserved.
- Project status generation ignores Python bytecode cache directories while
  still rejecting unregistered source components.

## Verification before publication

verify: backend and frontend production builds passed. The device-link suite
passed all 12 tests. Core User Journeys passed all 43 tests, with zero skips or
retries, using synthetic audio and intercepted API requests.

verify: strict Mypy passed 61 existing sidecar files and all nine isolated
analyzer files. Both final lock audits passed using the existing exception
policy; no new advisory was suppressed. A fresh Linux environment installed the
DCLAP runtime with required hashes, imported its HTTP server, and tokenized
offline without test dependencies. Old and patched Transformers returned
identical token IDs and attention masks on the same assets and runtime NumPy.

verify: Gitleaks passed against published history with the narrow exceptions;
controls confirmed that a different UUID and a prefixed value still fail.
Project registry tests passed four cases, including a reproduced failing cache
case; Python workflow contract tests passed three cases. Generated project
status and diff checks passed.

The full backend coverage run on Windows failed in other filesystem-related
tests and its result serializer. It is not recorded as a successful full gate.
The Linux GitHub run must confirm the complete supported CI gate after
publication. Browser provisioning was required before the successful local
run; missing-browser attempts are not functional test results.

## Deployment boundary

The production read-only check still showed API `bd67ce0d` and web/worker/YouTube
labels `51e7ef01`, with healthy containers and HTTP 200 on the public homepage.
The website was not updated by this work. Publishing source or GHCR images
does not establish that production has adopted these changes.

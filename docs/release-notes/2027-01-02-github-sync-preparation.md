# GitHub synchronization preparation

## Source snapshots

- Home forge main: `c204f52004c6aae8e5d2b96d1da4ebeff34b8e8e`.
- Home forge dev: `b399d306e620a044b065e4e19485cc0912fde934`.
- GitHub main before synchronization: `3e85cab88f9ecc1fb88f401705234a789992bb8d`.
- GitHub dev before synchronization: `a66f1e6503ef8672220eb73db94425290b6d07bf`.

Both home forge heads descend from their GitHub counterparts. The home forge main and dev have identical trees, but different integration histories. A synchronization must preserve history without a force push.

The deployed playback components include commits from a separate branch. The home forge main snapshot alone must not be described as an exact export of the deployed application. This preparation does not deploy services or change databases.

## GitHub compatibility adjustment

The Core User Journeys workflow restores the existing pinned `actions/upload-artifact` reference. GitHub Actions does not accept a Forgejo HTTPS action URL in `uses`. The separate `.forgejo` verification workflow is unchanged.

verify: the pre-change check found the unsupported URL at line 48. After the adjustment, all eleven GitHub workflow YAML files parse, the step-level action reference check passes for 70 references, and `git diff --check` passes. These checks do not execute actions or replace an actual GitHub Actions run.

The home forge reports successful verification statuses for both exact source heads. Those are historical results from that runner, not new local application builds or GitHub CI results. No application source changes are introduced by this compatibility adjustment.

Publication and deployment are separate actions. This note records preparation only; final destination refs and actual publication results must be recorded after they are confirmed.

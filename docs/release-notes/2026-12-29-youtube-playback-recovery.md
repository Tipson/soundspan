# Проверка восстановления воспроизведения YouTube 29 декабря 2026 года

## Код и выпуск

- dev: PR #10 (защита веб-плеера от автозапуска после терминальной ошибки) и PR #11 (раздельные паузы provider challenge), merge `65bd69d2`.
- main: PR #12, минимальный backport обоих исправлений, merge `cab4373e`.
- Production frontend: база `51e7ef01` + guard `1c404b1a`, image `sha256:534b3d3b58ece88daf9be85f1fc24ed05e23e635b1c5a7c867b75ca1d7d0ae8f`, label `feature-51e7ef01-fg-1c404b1a`. База `51e7ef01` не входит в dev/main; production-сборку нельзя заменять сборкой из dev/main без проверки 29 файлов различий.
- Production ytmusic-streamer: overlay `89b5a4c7` на образ `po-recovery-a1700727`, image `sha256:821b9d70236c09c587a028c06f479584b57d0be1be1b8aaafd09b98bccdd4b3f`; `/app/ytmusic_stream.py` SHA256 `acf5175e006deab5ab3a7100075c8436a3ab8cbabe62e9bb9dfc89e1988d3484`. Pacer и PO fallback оставлены production-версии. POT image не менялся, но контейнер пересоздан вместе с ytmusic из-за общего network namespace.
- Backend и backend-worker не пересобирались; их image и container ID не менялись.

## Причина и исправление

- Первичный сбой — per-video provider challenge YouTube: HTTP 503 прокси и исчерпанный резервный источник. Media Session `nexttrack` и кнопка Next в плеере вызывают одно действие.
- В production ytmusic уже были раздельные слушательская и фоновая паузы, но слушательская росла экспоненциально до 720 с и блокировала записи, которые извлекались успешно. Исправление ограничивает слушательскую паузу 90 секундами; фоновые отказы оставляют 90→180→360→720→900 с. Успешная попытка сбрасывает окно.
- Веб-плеер мог вызвать `play()` уже после терминальной ошибки YouTube при возврате из фона. Guard сохраняет выбранную запись и ошибку до Retry или Next.

## Проверки

- verify: preflight 23/23; deploy rc=0; post-deploy rc=0.
- verify: frontend, ytmusic и POT healthy; backend и worker сохранили image и container ID. health backend→ytmusic, live/ready backend, health frontend — 200; POT `/ping` — 200 из общего netns; frontend на host-порту — 200.
- verify: 164 ytmusic-теста; 4 набора frontend-тестов; frontend typecheck; Prettier; `git diff --check` — exit 0.
- verify: CI `workflow_dispatch` run 54 для `1c404b1a` успешен. Push run 53 упал на установке `@prisma/engines` из-за TLS-таймаута, не на коде. Финальные push-проверки merge-коммитов dev/main на момент выпуска были в очереди.
- Проверка natural playback и возврата из фона на телефоне не форсировалась и остаётся владельцу.

## Ограничение

Per-video YouTube `LOGIN_REQUIRED` остаётся отказом YouTube. Слушательская пауза 90 с меняет длительность блокировки, но не делает такую запись доступной. Guard лишь не запускает повторный `play()` после терминальной ошибки и не устраняет отказ. Выбор cookies/аккаунта или другого egress относится к отдельному решению.

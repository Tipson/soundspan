# Статус проекта

<!-- Сгенерировано из `docs/knowledge/project-map.json` командой `npm run project:status`. Не редактировать вручную. -->

Страница собирает компоненты и зафиксированные зависимости проекта.
Факты о текущем выпуске, проверке и работе сервера остаются в
[STATE](STATE.md) и датированных [release notes](../release-notes/).

## Компоненты

| ID | Компонент | Тип | Где | Ответственность |
| --- | --- | --- | --- | --- |
| `web` | Web-клиент | приложение | `frontend` | Next.js-интерфейс; проксирует API и WebSocket на backend. |
| `mobile-app` | Android-клиент | приложение | `mobile` | Нативное приложение для Android; работает с тем же HTTP API. |
| `api` | Backend API | сервис | `backend` | REST/WebSocket API, источники, рекомендации, раздача медиа. |
| `worker` | Backend worker | сервис | `backend/src/workers` | Фоновые задания, очереди и периодические процессы. |
| `ytmusic-streamer` | YouTube Music sidecar | сервис | `services/ytmusic-streamer` | Поиск, метаданные и аудио YouTube Music через yt-dlp. |
| `audio-analyzer` | Audio analyzer | сервис | `services/audio-analyzer` | Анализ аудио и расчёт признаков для рекомендаций. |
| `censor-detector` | Пакетное сравнение версий | приложение | `scripts/censor-detector` | Сопоставляет локальные версии треков, анализирует различия на CPU и готовит результаты для админки. |
| `vibe-provider-dclap` | Vibe provider DCLAP | сервис | `services/vibe-provider-dclap` | Текстовые и аудио-эмбеддинги DCLAP. |
| `postgres` | PostgreSQL + pgvector | хранилище | — | Основное хранилище приложения, включая embeddings. |
| `redis` | Redis | хранилище | — | Кэш, очереди, Listen Together presence и OIDC state. |
| `media-metadata-contract` | Media metadata contract | пакет | `packages/media-metadata-contract` | Общий контракт метаданных для backend и frontend. |
| `services-common` | Общие модули sidecar | пакет | `services/common` | Логирование и общие помощники Python-сервисов. |
| `youtube` | YouTube / YouTube Music | внешний | — | Внешний источник метаданных и аудио. |
| `bgutil-pot-provider` | bgutil PO-token provider | внешний | — | Отдельный HTTP-провайдер PO Token; нужен только при bot challenge. |
| `peer-soundspan` | Peer-экземпляр Soundspan | внешний | — | Другой экземпляр Soundspan для федеративного каталога и потоков. |
| `oidc` | OIDC-провайдер | внешний | — | Внешняя аутентификация по OpenID Connect. |
| `censorship-analyzer` | Censorship analyzer sidecar | сервис | `services/censorship-analyzer` | Опциональные вычисления и диагностические клипы из разрешённого локального аудио; без доступа к PostgreSQL и Redis. |

## Зависимости

```mermaid
flowchart LR
    c0["Web-клиент"]
    c1["Android-клиент"]
    c2["Backend API"]
    c3["Backend worker"]
    c4["YouTube Music sidecar"]
    c5["Audio analyzer"]
    c6["Пакетное сравнение версий"]
    c7["Vibe provider DCLAP"]
    c8["PostgreSQL + pgvector"]
    c9["Redis"]
    c10["Media metadata contract"]
    c11["Общие модули sidecar"]
    c12["YouTube / YouTube Music"]
    c13["bgutil PO-token provider"]
    c14["Peer-экземпляр Soundspan"]
    c15["OIDC-провайдер"]
    c16["Censorship analyzer sidecar"]
    c0 -->|"HTTP + WebSocket"| c2
    c0 -->|"пакет"| c10
    c1 -->|"HTTP"| c2
    c2 -->|"HTTP"| c4
    c2 -->|"HTTP"| c7
    c2 -->|"база данных"| c8
    c2 -->|"кэш и очереди"| c9
    c2 -->|"пакет"| c10
    c2 -->|"HTTPS"| c14
    c2 -->|"HTTPS"| c15
    c2 -.->|"HTTP (опционально)"| c16
    c3 -->|"HTTP"| c7
    c3 -->|"база данных"| c8
    c3 -->|"очередь"| c9
    c3 -.->|"HTTP (опционально)"| c16
    c4 -->|"пакет"| c11
    c4 -->|"HTTPS"| c12
    c4 -.->|"HTTP (опционально)"| c13
    c5 -->|"база данных"| c8
    c5 -->|"очередь"| c9
    c5 -->|"пакет"| c11
    c6 -.->|"HTTP (опционально)"| c2
    c7 -->|"пакет"| c11
    c16 -->|"пакет"| c11
```

| От | К | Тип | Основание | Пояснение |
| --- | --- | --- | --- | --- |
| Web-клиент | Backend API | HTTP + WebSocket | архитектура | Проксирование /api/*, /rest/* и Listen Together WebSocket через frontend/server.js. |
| Web-клиент | Media metadata contract | пакет | код | Сборочная зависимость frontend. |
| Android-клиент | Backend API | HTTP | код | Прямые запросы Android-клиента к REST API. |
| Backend API | YouTube Music sidecar | HTTP | архитектура | Поиск, browse и потоковое аудио; внутренний секрет. |
| Backend API | Vibe provider DCLAP | HTTP | архитектура | Текстовые эмбеддинги; внутренний секрет. |
| Backend API | PostgreSQL + pgvector | база данных | архитектура | Доступ через Prisma; основное состояние приложения. |
| Backend API | Redis | кэш и очереди | архитектура | Кэш, очереди, OIDC state и Listen Together presence. |
| Backend API | Media metadata contract | пакет | код | Общий типизированный контракт метаданных. |
| Backend API | Peer-экземпляр Soundspan | HTTPS | архитектура | Федеративный каталог, обложки и потоки /api/federation/v1. |
| Backend API | OIDC-провайдер | HTTPS | архитектура | Discovery, token exchange и JWKS. |
| Backend API | Censorship analyzer sidecar | HTTP (опционально) | код | Постановка и чтение диагностических клипов с проверкой ревизий; внутренний секрет. |
| Backend worker | Vibe provider DCLAP | HTTP | архитектура | Аудио-эмбеддинги. |
| Backend worker | PostgreSQL + pgvector | база данных | архитектура | Состояние фоновых заданий и результаты. |
| Backend worker | Redis | очередь | архитектура | Очереди Bull/streams и захват задач. |
| Backend worker | Censorship analyzer sidecar | HTTP (опционально) | код | Вычисление признаков для проверенных локальных файлов; задания и результаты принадлежат backend. |
| YouTube Music sidecar | Общие модули sidecar | пакет | код | Логирование, загрузки и общие помощники Python-сервисов. |
| YouTube Music sidecar | YouTube / YouTube Music | HTTPS | код | Метаданные и аудио YouTube Music через yt-dlp. |
| YouTube Music sidecar | bgutil PO-token provider | HTTP (опционально) | код | PO Token fallback только при bot challenge; без провайдера остаётся прежний путь. |
| Audio analyzer | PostgreSQL + pgvector | база данных | архитектура | Записывает результаты анализа. |
| Audio analyzer | Redis | очередь | архитектура | Читает очередь задач анализа. |
| Audio analyzer | Общие модули sidecar | пакет | код | Логирование и общие помощники Python-сервисов. |
| Пакетное сравнение версий | Backend API | HTTP (опционально) | код | Административная загрузка JSON-результатов без аудио. |
| Vibe provider DCLAP | Общие модули sidecar | пакет | код | Окружение, логирование и HTTP-помощники Python-сервисов. HTTPX объявляется прямой runtime-зависимостью DCLAP независимо от клиента Hugging Face Hub. |
| Censorship analyzer sidecar | Общие модули sidecar | пакет | код | Проверка внутреннего секрета, безопасные ошибки и логирование. |

## Как обновлять

- Изменились компонент или зависимость — правьте `docs/knowledge/project-map.json` и запустите `npm run project:status`.
- Если владелец сказал, что что-то зависит от чего-то, добавьте ребро `from → to` с `"source": "owner"`; если это меняет архитектурное решение, обновите [DECISIONS](DECISIONS.md).
- `npm run project:status:check` запускается в CI и падает, если этот файл разошёлся с реестром.
- Живое состояние и границы проверки: [STATE](STATE.md), [CHANGELOG](../../CHANGELOG.md), [Архитектура](../ARCHITECTURE.md), [Release notes](../release-notes/).

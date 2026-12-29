# SuperBrain Architecture Diagrams

Diagrams of the current SuperBrain architecture, data flows, navigation, AI routing, and Docker deployment.

## System Architecture

```text
+-----------------------------------------------------------------------------+
|                                  SuperBrain                                 |
|                                                                             |
|  +-----------------------------------------------------------------------+  |
|  |  Android App (React Native 0.81 / Expo SDK 54 / com.superbrain.groups)|  |
|  |                                                                       |  |
|  |  Screens (20)  -->  Services (TypeScript)  -->  localDb.ts (SQLite)   |  |
|  |                           |                                           |  |
|  |                           +--> api.ts (personal & /host routes)       |  |
|  |                           +--> groupApi.ts --> nativeOutbox.ts        |  |
|  |                                                    |                  |  |
|  |                                Kotlin Outbox (Ed25519 keys, WorkMgr,  |  |
|  |                                share targets, alerts, Keystore)       |  |
|  +------------------------------------+-------------------------+--------+  |
|                                       | X-API-Key               | Ed25519   |
|                                       | (Access Token)          | (/g/v1/*) |
|                                       v                         v           |
|  +-----------------------------------------------------------------------+  |
|  |           FastAPI Backend (Python 3.12 Docker / 3.10+ local)          |  |
|  |                                                                       |  |
|  |  api.py (personal, queue, /settings, /host owner, /library)           |  |
|  |  groups/routes.py (/g/v1/*, /i, /host/*)                              |  |
|  |        |                    |                    |                    |  |
|  |        v                    v                    v                    |  |
|  |  ModelRouter           main.py Orchestrator   groups/ Hosting         |  |
|  |  - OpenCode (opt.)     - visual_analyze.py    - state.py (pure rules) |  |
|  |  - Groq                - audio_transcribe.py  - sync.py (peer repl.)  |  |
|  |  - Gemini              - music_identifier.py  - analysis.py (jobs)    |  |
|  |  - OpenRouter          - text_analyzer.py     - net.py (signed HTTP)  |  |
|  |  - Ollama              - youtube_analyzer.py  - url_guard.py          |  |
|  |                        - webpage_analyzer.py                          |  |
|  |                        - caption.py                                   |  |
|  |        |                    |                    |                    |  |
|  |        v                    v                    v                    |  |
|  |  superbrain.db (WAL)                     groups.db (WAL, secure_del)  |  |
|  |  analyses, processing_queue,             meta, groups, records, undos,|  |
|  |  collections, group_jobs,                dropped, undone, posts,      |  |
|  |  share_links, deleted_log                blobs, blob_refs, peers, ... |  |
|  +-----------------------------------------------------------------------+  |
+-----------------------------------------------------------------------------+
```

## Content Analysis & Save Flow

```text
Share URL (Instagram / YouTube / Web page)
  |
  +--> Android ShareActivity
         |
         +--> Tapped a group target in share sheet --> OneTap (no screen)
         +--> Tapped SuperBrain --> ShareHandlerScreen (pick collections / up to 2 groups)
                                        |
                                        v
                     Kotlin Outbox (stored locally first)
                       |                            |
        POST /analyze (wait: false)         POST /g/v1/records (signed)
                       |                            |
                       v                            v
                Your server                 Any group host
           (returns headers:                       |
            X-SuperBrain-Shortcode,                +<-- /g/v1/sync --> other hosts
            X-SuperBrain-Save-State,               |
            X-SuperBrain-Already-Saved)            v
                       |                   POST /g/v1/changes (all members)
                       v
         Link Validator (link_checker.py + url_guard.py)
           |
           +--> Cache hit (complete) --> return cached post
           +--> Queue miss --> processing_queue (max_concurrent = 1)
                                   |
                                   v
                   Queue Worker (single leader via process_lock.py)
                     |
                     +--> Instagram: visual + audio + music + text in parallel
                     +--> YouTube: Gemini native analysis
                     +--> Web page: scraper + AI summary
                     |
                     v
            Save to superbrain.db (analyses table)
            (Up to 3 attempts, 20-minute ANALYSIS_LIMIT per run)
```

## App Navigation Hierarchy

```text
RootStack (20 screens in superbrain-app/src/screens/)
├── Splash                  Startup / initialization
├── Home                    Feed, search, category filter
├── Library                 Collections, groups, failed analyses
├── Settings                Server URL, Access Token, profile, hosting, blocked people
├── PostDetail              Full post view, edit, re-analyze, delete
├── CollectionDetail        Posts in a collection
├── ShareHandler            Save panel for shared links (collections, up to 2 groups, undo)
├── FailedAnalysis          Failed analyses on device
├── RetryQueue              Server retry queue (re-run or delete)
├── AIProvider              Provider keys and OpenCode plan/models/thinking level
├── Instagram               Instagram credentials
├── DataImportExport        JSON / ZIP import and export
├── QRScanner               Scan server QR code or group invite
├── Profile                 Ed25519 key setup, name, photo, recovery code, forget shares
├── ServerHosting           Server name, public address, daily limit, hosted groups
├── BlockedPeople           View and unblock people locally
├── GroupDetail             Group feed, members, hosting switch, pin, mute, owner actions
├── AddPeople               Create invite links/QR codes or send requests to contacts
├── GroupRequests           Accept, ignore, or block join requests
└── InviteJoin              Join a group from an invite link
```

## Model Router Decision Flow

```text
AI request (text or vision)
  |
  +--> If OpenCode model configured for this task (priority -100):
  |      try OpenCode (with chosen thinking level)
  |      if text model fails and vision model is set, try vision model for summary
  |
  +--> Ranked fallback order (EMA smoothing alpha = 0.3):
  |      Text:   Groq -> Gemini -> OpenRouter -> Ollama
  |      Vision: Gemini -> Groq -> OpenRouter -> Ollama
  |
  +--> Result:
         Success --> update EMA latency in config/model_rankings.json
         HTTP 429 --> 30-minute cooldown (1800 s), try next model
         Other error --> 5-minute cooldown (300 s), try next model
```

OpenRouter free models refresh every 6 hours into `config/openrouter_free_models.json`.

## Group Host Replication

```text
Member A's Phone  --(Ed25519 signed POST /g/v1/records)-->  Host 1
Member B's Phone  --(Ed25519 signed POST /g/v1/records)-->  Host 2
                                                              ^
                                   POST /g/v1/sync (long poll)|
                                                              v
                                                            Host 3

Each host verifies every record signature and derives identical state
using backend/groups/state.py (independent of arrival order).
```

## Docker Deployment Architecture

```text
Docker host
  |
  +-- Port 5000 --> Container: superbrain (or superbrain-api via Compose)
                      Image: ghcr.io/shashwanthn/superbrain-server:latest
                      Base: python:3.12-slim (non-root appuser, uid 1000)
                      Healthcheck: GET /ping (unauthenticated)
                      Volumes:
                        superbrain-data   -> /app/data   (superbrain.db, groups.db)
                        superbrain-config -> /app/config (token.txt, server.key, AI config)
```

## Key File Reference

| Component | File | Purpose |
|---|---|---|
| API server & queue worker | `backend/api.py` (2457 lines) | Personal, queue, settings, `/library`, and owner `/host` routes |
| Orchestrator | `backend/main.py` (926 lines) | Parallel analysis execution and result saving |
| Model router | `backend/core/model_router.py` (1499 lines) | Multi-provider routing, EMA ranking, cooldowns |
| Library DB | `backend/core/database.py` (1322 lines) | `superbrain.db` schema, migrations, queue claims |
| Group routes | `backend/groups/routes.py` | `/g/v1/*`, `/i`, and `/host/*` routes |
| Group store | `backend/groups/store.py` | `groups.db` schema, views, blobs, replication state |
| App root | `superbrain-app/App.tsx` | Navigation stack and notification handlers |
| API client | `superbrain-app/src/services/api.ts` (978 lines) | REST client for personal and `/host` routes |
| Native outbox | `superbrain-app/android/app/src/main/java/com/superbrain/mobile/outbox/` | Ed25519 keys, offline queue, share targets, alerts |

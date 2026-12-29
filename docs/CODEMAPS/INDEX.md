# SuperBrain Codemap

**Last Updated:** 2026-12-28
**Project Type:** Full-stack Mobile Application (React Native + Python Backend)

## Architecture Overview

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                           SUPERBRAIN ARCHITECTURE                           │
├─────────────────────────────────────────────────────────────────────────────┤
│                                                                             │
│  ┌──────────────────┐         ┌──────────────────────────────────────────┐  │
│  │   React Native   │         │              Python Backend              │  │
│  │      Mobile      │         │              (FastAPI)                   │  │
│  │      App         │         │   Personal API + /host + /g/v1 hosting   │  │
│  └────────┬─────────┘         └──────────────────┬───────────────────────┘  │
│           │                                          │                       │
│           │            ┌──────────────────────────────▼───────────────────┐  │
│           │            │           SQLite Databases (WAL mode)            │  │
│           │            │   superbrain.db (posts, queue, collections)      │  │
│           │            │   groups.db (signed records, views, blobs)       │  │
│           │            └──────────────────────────────────────────────────┘  │
│           │                                          │                       │
│           │            ┌──────────────────────────────▼───────────────────┐  │
│           │            │        AI Services & Peer Group Hosts            │  │
│           │            │   (Groq, Gemini, OpenRouter, OpenCode, Ollama)   │  │
│           └───────────►└──────────────────────────────────────────────────┘  │
│                                                                             │
└─────────────────────────────────────────────────────────────────────────────┘
```

## Key Areas

| Area | Description | Location |
|------|-------------|----------|
| **Frontend** | React Native/Expo mobile app + Kotlin outbox | `superbrain-app/` |
| **Backend** | FastAPI REST API server | `backend/` |
| **Groups** | Peer-hosted groups, signed records, replication | `backend/groups/` |
| **Database** | SQLite (`superbrain.db` and `groups.db`) | `backend/core/database.py`, `backend/groups/store.py` |
| **Analyzers** | AI content analysis modules | `backend/analyzers/` |
| **API** | REST endpoints and authentication | `backend/api.py`, `backend/groups/routes.py` |
| **Shared fixtures** | Cross-platform test vectors | `shared/` |

## Directory Structure

```
superbrain/
├── superbrain-app/           # React Native (Expo) Mobile App
│   ├── src/
│   │   ├── services/         # API, SQLite, Groups, and outbox services
│   │   │   ├── api.ts        # Main API service (978 lines)
│   │   │   ├── collections.ts # Collections management
│   │   │   ├── groups.ts     # Identity, profile, create, join, host, leave
│   │   │   ├── groupApi.ts   # /g/v1 client via nativeOutbox
│   │   │   ├── groupAddress.ts # Host addresses, invite links, deep links
│   │   │   ├── groupFormat.ts # Group UI helpers
│   │   │   ├── groupLogic.ts # Pure rules for panel, feed merging, undo
│   │   │   ├── groupPrefs.ts # Group only default, pin, mute, last used
│   │   │   ├── groupSync.ts  # Multi-host POST /g/v1/changes sync
│   │   │   ├── groupTypes.ts # Group protocol types
│   │   │   ├── localDb.ts    # SQLite on phone (posts + group tables)
│   │   │   ├── nativeOutbox.ts # Bridge to Kotlin outbox
│   │   │   ├── outboxBridge.ts # Keeps app and outbox synced
│   │   │   ├── postsCache.ts # Local post cache
│   │   │   ├── syncService.ts # Full/delta personal sync
│   │   │   ├── linkId.ts     # Link IDs matching link_checker.py
│   │   │   ├── saveOutcome.ts # /analyze reply interpretation
│   │   │   ├── shareLink.ts  # Shared deep link capture
│   │   │   ├── qr.ts         # QR code generator
│   │   │   ├── notificationService.ts
│   │   │   ├── taxonomySupport.ts
│   │   │   ├── urlUtils.ts
│   │   │   └── uuid.ts
│   │   ├── theme/            # UI theming
│   │   │   └── colors.ts
│   │   ├── types/            # TypeScript interfaces
│   │   │   └── index.ts
│   │   ├── screens/          # App screens (20 screens)
│   │   │   ├── HomeScreen.tsx
│   │   │   ├── LibraryScreen.tsx
│   │   │   ├── SettingsScreen.tsx
│   │   │   ├── CollectionDetailScreen.tsx
│   │   │   ├── PostDetailScreen.tsx
│   │   │   ├── InstagramScreen.tsx
│   │   │   ├── AIProviderScreen.tsx
│   │   │   ├── DataImportExportScreen.tsx
│   │   │   ├── FailedAnalysisScreen.tsx
│   │   │   ├── RetryQueueScreen.tsx
│   │   │   ├── ShareHandlerScreen.tsx
│   │   │   ├── QRScannerScreen.tsx
│   │   │   ├── ProfileScreen.tsx
│   │   │   ├── ServerHostingScreen.tsx
│   │   │   ├── BlockedPeopleScreen.tsx
│   │   │   ├── GroupDetailScreen.tsx
│   │   │   ├── AddPeopleScreen.tsx
│   │   │   ├── GroupRequestsScreen.tsx
│   │   │   ├── InviteJoinScreen.tsx
│   │   │   └── SplashScreen.tsx
│   │   └── components/       # Reusable components
│   │       ├── BottomNav.tsx
│   │       ├── ConfirmDialog.tsx
│   │       ├── CustomToast.tsx
│   │       ├── GroupAvatar.tsx
│   │       ├── OpenCodeSettings.tsx
│   │       ├── QrCode.tsx
│   │       └── UILibrary.tsx
│   ├── android/              # Native Android project (Kotlin outbox)
│   ├── App.tsx               # Root component
│   ├── app.json              # Expo configuration
│   └── package.json
│
├── backend/                  # Python FastAPI Backend
│   ├── api.py                # FastAPI endpoints (2457 lines)
│   ├── main.py               # Content analysis orchestrator
│   ├── start.py              # Setup wizard, tunnel, writes config/public_address
│   ├── reset.py              # Reset / clean utility
│   ├── core/
│   │   ├── database.py       # SQLite operations (superbrain.db)
│   │   ├── link_checker.py   # URL validation
│   │   ├── url_guard.py      # Public-only outbound download guard
│   │   ├── model_router.py   # AI model routing
│   │   ├── opencode.py       # OpenCode provider
│   │   ├── thumbnails.py     # Small thumbnail copies
│   │   ├── process_lock.py   # Cross-process locks
│   │   ├── parent_watch.py   # Stops child analysis if parent dies
│   │   ├── token_file.py     # Shared token file access
│   │   └── category_manager.py
│   ├── groups/               # Peer-hosted groups (groups.db)
│   │   ├── config.py
│   │   ├── records.py
│   │   ├── links.py
│   │   ├── state.py
│   │   ├── store.py
│   │   ├── images.py
│   │   ├── net.py
│   │   ├── sync.py
│   │   ├── analysis.py
│   │   └── routes.py
│   ├── analyzers/            # Content analysis modules
│   │   ├── visual_analyze.py # Video/image analysis
│   │   ├── audio_transcribe.py # Audio transcription
│   │   ├── music_identifier.py # Music detection
│   │   ├── text_analyzer.py  # Text/metadata analysis
│   │   ├── youtube_analyzer.py
│   │   ├── webpage_analyzer.py
│   │   └── caption.py        # Instagram caption fetching
│   ├── instagram/            # Instagram integration
│   │   ├── instagram_downloader.py
│   │   └── instagram_login.py
│   ├── scripts/
│   │   └── check_api.py      # Manual probe against a running server
│   ├── utils/                # Utility scripts
│   ├── tests/                # Backend tests
│   └── requirements.txt
│
├── shared/                   # Shared test vectors
│   ├── group_records.json
│   ├── link_ids.json
│   └── make_group_records.py
│
└── docs/                     # Documentation
    ├── GROUPS_DESIGN.md
    ├── GROUPS_PROTOCOL.md
    └── CODEMAPS/
        ├── INDEX.md          # This file
        ├── FRONTEND.md       # Frontend details
        ├── BACKEND.md        # Backend details
        └── DATABASE.md       # Database schema
```

## Data Flow

```
User Input / Share
      │
      ▼
┌─────────────────┐
│  Frontend App   │ ◄─── X-API-Key (personal) / Ed25519 keys (groups)
│  (React Native  │
│ + Kotlin outbox)│
└────────┬────────┘
         │ HTTPS
         ▼
┌──────────────────────────────────────────┐
│           FastAPI Backend                │
│                                          │
│  ┌─────────────┐    ┌─────────────────┐ │
│  │  /analyze   │───►│ Content Download │ │
│  │  /settings  │───►│ AI Provider Mgmt │ │
│  │  /host/*    │───►│ Group Host Admin │ │
│  │  /g/v1/*    │───►│ Peer Group Sync  │ │
│  │  /import    │───►│ Data Import      │ │
│  │  /export    │───►│ Data Export      │ │
│  └─────────────┘    └────────┬──────────┘ │
│           │                  │            │
│           ▼                  ▼            │
│  ┌─────────────────────────────────────┐  │
│  │      Analysis Pipeline              │  │
│  │  • Visual (Vision models)           │  │
│  │  • Audio (Whisper)                  │  │
│  │  • Music (Shazam)                   │  │
│  │  • Text (LLM)                       │  │
│  └─────────────┬───────────────────────┘  │
│                │                           │
│                ▼                           │
│  ┌─────────────────────────────────────┐  │
│  │         SQLite Databases            │  │
│  │  • superbrain.db (posts, queue,     │  │
│  │    collections, group_jobs)         │  │
│  │  • groups.db (records, posts, blobs)│  │
│  └─────────────────────────────────────┘  │
└──────────────────────────────────────────┘
          │
          ▼ JSON Response
┌─────────────────┐
│  Frontend App   │
│  • Display post │
│  • Cache locally│
│  • Sync groups  │
└─────────────────┘
```

## External Dependencies

### Frontend
- **React Native** 0.81.5 - Mobile framework
- **Expo** 54 - Development platform
- **@react-navigation** 7 - Navigation
- **axios** 1.13 - HTTP client
- **@react-native-async-storage** - Local storage
- **expo-sqlite** - Local SQLite storage on device

### Backend
- **FastAPI** - Web framework
- **sqlite3** (stdlib) - Local SQLite databases (`superbrain.db`, `groups.db`)
- **cryptography** - Ed25519 signatures for groups
- **Pillow** - Image validation and WebP encoding
- **instaloader** & **instagrapi** - Instagram content download
- **pydantic** - Data validation

## Related Documentation

- [Frontend Codemap](FRONTEND.md)
- [Backend Codemap](BACKEND.md)
- [Database Schema](DATABASE.md)
- [Groups Design](../GROUPS_DESIGN.md)
- [Groups Protocol](../GROUPS_PROTOCOL.md)
- [Docs Index](../README.md)

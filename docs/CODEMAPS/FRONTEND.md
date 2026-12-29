# Frontend Codemap

**Last Updated:** 2026-12-28
**Location:** `superbrain-app/`

## Architecture

```
Screens  ──►  Services (TypeScript)  ──►  Your SuperBrain server   (api.ts)
                 │        │          ──►  Group hosts via outbox   (groupApi.ts)
                 │        └─ localDb.ts: posts and group feeds (SQLite)
                 ▼
          nativeOutbox.ts
                 ▼
     Outbox (Kotlin, android/)       ──►  Your server and group hosts
```

On Android, the Kotlin outbox holds the person's Ed25519 key, signs and verifies `/g/v1` requests and replies, does all sending of saved links and group shares, and works while the app is closed. The TypeScript side reads, syncs and manages.

## App Screens

| Screen | Purpose | File |
|--------|---------|------|
| **HomeScreen** | Main feed showing analyzed posts | `HomeScreen.tsx` |
| **LibraryScreen** | Collections, groups, and failed analyses | `LibraryScreen.tsx` |
| **SettingsScreen** | Server URL, token, profile, blocked people, server hosting | `SettingsScreen.tsx` |
| **CollectionDetailScreen** | View/edit a collection | `CollectionDetailScreen.tsx` |
| **PostDetailScreen** | View full post details | `PostDetailScreen.tsx` |
| **InstagramScreen** | Configure Instagram credentials | `InstagramScreen.tsx` |
| **AIProviderScreen** | Configure AI provider API keys and OpenCode models | `AIProviderScreen.tsx` |
| **DataImportExportScreen** | Import/export data | `DataImportExportScreen.tsx` |
| **FailedAnalysisScreen** | View failed analyses, retry | `FailedAnalysisScreen.tsx` |
| **ShareHandlerScreen** | Save panel for shared links: collections, up to 2 groups, undo | `ShareHandlerScreen.tsx` |
| **RetryQueueScreen** | Failed analyses waiting on the server: analyse again or delete | `RetryQueueScreen.tsx` |
| **QRScannerScreen** | Scan a server's QR code or a group invite | `QRScannerScreen.tsx` |
| **ProfileScreen** | Person key setup, name, photo, recovery code, forget shares | `ProfileScreen.tsx` |
| **ServerHostingScreen** | Server name, public address, daily limit for others' links, hosted groups | `ServerHostingScreen.tsx` |
| **BlockedPeopleScreen** | View and unblock people blocked on this phone | `BlockedPeopleScreen.tsx` |
| **GroupDetailScreen** | Group feed, members, hosting switch, pin, mute, owner actions | `GroupDetailScreen.tsx` |
| **AddPeopleScreen** | Create invite links and QR codes, or send requests to shared contacts | `AddPeopleScreen.tsx` |
| **GroupRequestsScreen** | Accept, ignore or block join requests | `GroupRequestsScreen.tsx` |
| **InviteJoinScreen** | Join a group from an invite link | `InviteJoinScreen.tsx` |
| **SplashScreen** | App startup and initialization | `SplashScreen.tsx` |

## Key Modules

### Services

| Module | Purpose | Exports |
|--------|---------|---------|
| `api.ts` | Main API communication with backend | ApiService - REST client including `/host` and `/library` (978 lines) |
| `collections.ts` | Collections management | CRUD operations for saved posts |
| `notificationService.ts` | Notifications | Local Watch Later and group notification handling |
| `postsCache.ts` | Local posts | Post cache on top of `localDb.ts`. On Android the native outbox does the sending; its own queue then only tracks what is being analysed |
| `syncService.ts` | Personal sync | Full and delta sync between the backend API and `localDb.ts` |
| `localDb.ts` | SQLite on the phone | Tables: `posts`, `sync_meta`, `groups`, `group_posts`, `undone_shares`, `group_cursors`, `group_outs`, `group_asks`, `ignored_asks`, `blocked_people` |
| `nativeOutbox.ts` | Native outbox | Typed interface to the Kotlin module |
| `outboxBridge.ts` | App and outbox in step | Keeps server URL, token, and `hostId` synced; handles deliveries |
| `groups.ts` | Groups service | Identity, profile, create, join, host toggle, invites, leave, forget, `/host` cache |
| `groupApi.ts`, `groupTypes.ts` | Group host client | `/g/v1` calls through `nativeOutbox.request` (never uses fetch or axios). Contract: `docs/GROUPS_PROTOCOL.md` |
| `groupAddress.ts` | Address rules | Host addresses, invite links, blob URLs, and deep links |
| `groupFormat.ts` | Group UI helpers | Photo picking, friendly errors, dates |
| `groupSync.ts` | Group feeds | Multi-host sync via `POST /g/v1/changes` |
| `groupLogic.ts` | Group decisions | Pure functions for the panel, feed merging, contacts, and undo |
| `groupPrefs.ts` | Group settings | "Group only" default, pin, mute, last used |
| `linkId.ts` | Link IDs | Same rules as the server's `link_checker.py` |
| `saveOutcome.ts` | Save result | Decides from the `/analyze` reply: accepted, failed or resend |
| `shareLink.ts` | Shared link | Reads the link from the deep link, decoded once |
| `qr.ts` | QR generator | Pure TypeScript QR code generator (ISO/IEC 18004) |
| `taxonomySupport.ts` | Category taxonomy | Optional server-driven category taxonomy helpers |
| `urlUtils.ts` | URL helper | Platform display name from URL |
| `uuid.ts` | UUID helper | UUID v4 generator |

### Native outbox (`android/app/src/main/java/com/superbrain/mobile/outbox/`)

| File | Purpose |
|------|---------|
| `Outbox.kt`, `OutboxDb.kt` | Links waiting to be sent (`entries` and `deliveries` SQLite tables) |
| `SendWorker.kt`, `Delivery.kt` | Sends with WorkManager; decides what each reply means |
| `Hosts.kt`, `Records.kt` | Signed `/g/v1` requests, reply verification, record signing and validation |
| `Identity.kt`, `Keys.kt` | Ed25519 person key, recovery code, and invite/record signing |
| `ShareTargets.kt`, `OneTap.kt` | Groups in Android's share sheet, and one-tap shares |
| `Notices.kt`, `UndoReceiver.kt`, `Foreground.kt` | Notifications, Undo button, and foreground state |
| `AlertsWorker.kt`, `Alerts.kt` | Checks hosts for new posts and requests about every 15 minutes |
| `Config.kt`, `Secrets.kt` | Server, groups, and settings; secrets encrypted with Android Keystore |
| `Http.kt`, `LinkParser.kt`, `Photo.kt` | Redirect-free HTTP, link IDs, and photo preparation |
| `OutboxModule.kt`, `OutboxApi.kt` | React Native bridge exposed to TypeScript |

`ShareActivity.kt`, one folder up, receives shares. Tests: `./gradlew :app:testDebugUnitTest`.

`android/` is edited by hand. Running `expo prebuild` would overwrite it.

### Types

| Interface | Purpose |
|-----------|---------|
| `Post` | Instagram/YouTube/webpage post data |
| `ApiResponse` | Standard API response wrapper |
| `QueueStatus` | Analysis queue state |
| `RetryQueueItem` | Failed analysis retry item |
| `Collection` | Saved posts collection |
| `DatabaseStats` | Database statistics |
| `FailedPost` | Failed analysis items |

### Components

| Component | Purpose |
|-----------|---------|
| `BottomNav.tsx` | Bottom navigation bar |
| `CustomToast.tsx` | Custom toast notifications |
| `ConfirmDialog.tsx` | Confirmation dialogs |
| `GroupAvatar.tsx` | Profile and group photos |
| `OpenCodeSettings.tsx` | OpenCode plan and model picker |
| `QrCode.tsx` | QR codes for invites |
| `UILibrary.tsx` | Shared animated UI components |

### Theme

| Module | Purpose |
|--------|---------|
| `colors.ts` | App color palette (primary, secondary, success, error, etc.) |

## API Service Methods

### Connection & Authentication

```typescript
// Token & server URL management
setApiToken(token: string): Promise<void>
getApiToken(): Promise<string | null>
setApiUrl(url: string): Promise<void>
getBaseUrl(): Promise<string>
clearServerConfig(): Promise<void>

// Connection testing
testConnection(): Promise<boolean>
isReachable(): Promise<boolean>
```

### Content Analysis

```typescript
// Analyze a URL (Instagram, YouTube, or webpage)
analyzePost(url: string): Promise<ApiResponse>

// Force re-analyze a cached post
reanalyzePost(url: string): Promise<ApiResponse>

// Quick caption fetch
getPostInfo(url: string): Promise<{shortcode, username, title, full_caption}>

// Analyze Instagram URL specifically
analyzeInstagramUrl(url: string): Promise<Post>
```

### Data Retrieval

```typescript
// Get all posts
getPosts(): Promise<Post[]>

// Get recent posts with limit
getRecentPosts(limit?: number): Promise<Post[]>

// Get posts by category
getPostsByCategory(category: string, limit?: number): Promise<Post[]>

// Search by tags
searchByTags(tags: string[], limit?: number): Promise<Post[]>

// Check cache for a post
checkCache(shortcode: string): Promise<Post | null>

// Get categories with counts
getCategories(): Promise<Array<{ id: string; name: string; count: number }>>
```

### Queue Management

```typescript
// Get current queue status
getQueueStatus(): Promise<QueueStatus | null>

// Get retry queue
getRetryQueue(): Promise<RetryQueueItem[]>

// Flush retry queue
flushRetryQueue(): Promise<{ flushed: number; items: string[] }>
```

### Posts Management

```typescript
// Delete a post
deletePost(shortcode: string): Promise<void>

// Update post metadata
updatePost(shortcode: string, updates: {category?, title?, summary?}): Promise<void>
```

### Collections

```typescript
// Get all collections
getCollections(): Promise<Collection[]>

// Create/update collection
upsertCollection(collection: Collection): Promise<Collection>

// Update collection posts
updateCollectionPosts(collectionId: string, postIds: string[]): Promise<Collection>

// Delete collection
deleteCollection(collectionId: string): Promise<void>
```

### Settings & Configuration

```typescript
// AI Providers
getAiProviders(): Promise<any>
setAiProviderKey(provider: string, apiKey: string): Promise<any>
deleteAiProviderKey(provider: string): Promise<any>

// Instagram Credentials
getInstagramCredentials(): Promise<any>
setInstagramCredentials(username: string, password: string): Promise<any>
deleteInstagramCredentials(): Promise<any>

// Reset Operations
resetApiToken(): Promise<{ success: boolean; new_token: string; message: string }>
resetDatabase(): Promise<{ success: boolean; deleted_count: number; message: string }>

// OpenCode & Queue
getOpenCodeSettings(plan?: OpenCodePlan, refresh?: boolean): Promise<OpenCodeSettings>
setOpenCodeSettings(settings: ...): Promise<any>
removeQueueItem(shortcode: string): Promise<void>

// Groups hosting (owner server)
getHostInfo(timeoutMs?: number): Promise<ServerHostInfo>
updateHostInfo(patch: { name?: string; address?: string | null; daily_limit?: number }): Promise<ServerHostInfo>
getHostProof(group: string, person: string): Promise<ServerHostProof>
startHostingGroup(groupId: string, records: any[], peers: Array<{ id: string; address: string }>): Promise<void>
stopHostingGroup(groupId: string, force?: boolean): Promise<void>
addToLibrary(payload: AddToLibraryRequest): Promise<AddToLibraryResponse>
```

### Import/Export

```typescript
// Import data
importData(file: File, mode: 'merge' | 'replace'): Promise<any>

// Export data
getExportHeaders(): Promise<Headers>
getExportUrl(format: 'json' | 'zip'): Promise<string>
```

### System

```typescript
// Test backend connection
testConnection(): Promise<boolean>

// Check if backend is reachable
isReachable(): Promise<boolean>

// Get database statistics
getStats(): Promise<DatabaseStats | null>
```

## Configuration

### API Configuration
- Default URL: `process.env.EXPO_PUBLIC_API_URL || 'http://localhost:5000'` until configured in Settings
- Authentication: `X-API-Key` header (8-character alphanumeric Access Token)
- Token stored in AsyncStorage (and copied to Android Keystore-backed native outbox)

### Key Dependencies
```json
{
  "@react-native-async-storage/async-storage": "^2.2.0",
  "@react-navigation/native": "^7.1.28",
  "@react-navigation/native-stack": "^7.11.0",
  "axios": "^1.13.4",
  "expo": "~54.0.33",
  "expo-camera": "~17.0.10",
  "expo-document-picker": "~14.0.8",
  "expo-file-system": "~19.0.21",
  "expo-haptics": "~15.0.8",
  "expo-notifications": "^0.32.16",
  "expo-sharing": "~14.0.8",
  "expo-sqlite": "~16.0.10",
  "react": "19.1.0",
  "react-native": "0.81.5"
}
```

## Post Interface

```typescript
interface Post {
  shortcode: string;
  url: string;
  username: string;
  title: string;
  summary: string;
  tags: string[];
  music: string;
  category: string;
  content_type?: 'instagram' | 'youtube' | 'webpage';
  thumbnail?: string;
  thumbnail_url?: string;
  likes?: number;
  post_date?: string;
  analyzed_at?: string;
  processing?: boolean;
}
```

## Data Flow

```
Share from another app ─► ShareActivity ─┬─ tapped a group ─► OneTap (no screen)
                                         └─ otherwise ─► ShareHandlerScreen ─► Save
                                                                │
                             Outbox (stored on the phone first) ◄┘
                                │                    │
                POST /analyze (wait: false)     POST /g/v1/records (signed)
                                ▼                    ▼
                          Your server         Any group host ◄── /g/v1/sync ──► Other hosts
                                                     │
                                                     ▼
                                            everyone's group feed
```

A link leaves the outbox once its destination confirms it (one host is enough for a group share). The phone fetches finished posts with the normal sync, and group feeds with `POST /g/v1/changes`.

## Related Areas

- [INDEX.md](INDEX.md) - Overall architecture
- [BACKEND.md](BACKEND.md) - Backend API details
- [DATABASE.md](DATABASE.md) - Data storage

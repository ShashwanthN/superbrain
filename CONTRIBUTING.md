# Contributing to SuperBrain

Thanks for helping. Bug reports, fixes, docs and features are all welcome. For a large change, open an [issue](https://github.com/ShashwanthN/superbrain/issues/new/choose) first so we can agree on the approach.

By taking part you agree to follow the [code of conduct](CODE_OF_CONDUCT.md). Contributions are licensed under [AGPL-3.0-only](LICENSE), like the rest of the project.

Do not report security problems in a public issue. See [SECURITY.md](SECURITY.md).

## Upstream

This repository is a fork of [sidinsearch/superbrain](https://github.com/sidinsearch/superbrain). If a bug also happens in upstream SuperBrain, please report it [there](https://github.com/sidinsearch/superbrain/issues) too, so that both projects can fix it. Groups and the OpenCode provider exist only in this fork, so report those here.

## What you need

- Python 3.12 and `ffmpeg` for the server
- Node.js 22 for the app and the launcher
- JDK 17 and the Android SDK for Android builds and tests

## Server

```bash
cd backend
python3.12 -m venv .venv
.venv/bin/pip install -r requirements.txt pytest
.venv/bin/python -m uvicorn api:app --port 5000 --reload
```

The server creates its database and `token.txt` in `backend/`. To keep them elsewhere, set `DATABASE_PATH` and `TOKEN_FILE`. Add `--host 0.0.0.0` if a phone on your network needs to reach it.

To try Groups with two servers on your own machine or network, set `GROUPS_ALLOW_LOCAL=1`. Hosts otherwise contact only public addresses.

## App

```bash
cd superbrain-app
npm ci
npm run android     # debug build on a device or emulator
```

The app has its own Kotlin code, so Expo Go cannot run it. The `android/` folder is edited by hand. **Never run `expo prebuild`**, which would overwrite it.

A debug build cannot be installed over a released app, because the signing keys differ. To install a second copy next to it:

```bash
cd superbrain-app/android
./gradlew :app:installDebug -PappId=com.superbrain.groups.dev -PappName="SuperBrain Dev"
```

A debug build loads its JavaScript from the development server, so keep `npm start` running.

## Tests

Run what your change touches. [CI](.github/workflows/ci.yml) runs all of these.

**Server.** Run one file at a time, as CI does.

```bash
cd backend
for f in tests/test_*.py; do .venv/bin/python -m pytest "$f" -q; done
```

The loop does not stop on a failure, so read each result. `tests/test_db.py` has no tests, so pytest exits with code 5 there. That is expected. `backend/test_backend.py` needs a running server and is not part of this set.

| Test file | Covers |
|---|---|
| `test_access_token.py`, `test_connect_info_security.py` | API authentication, the Access Token never leaking |
| `test_save_queue.py` | Accepted links are never lost |
| `test_processes.py` | Several server processes sharing one database |
| `test_pipeline.py`, `test_instagram_share.py` | Instagram analysis steps and `instagram.com/share/` links |
| `test_url_guard.py`, `test_untrusted_downloads.py` | Blocking private network addresses |
| `test_link_ids.py` | Link IDs against `shared/link_ids.json` |
| `test_group_state.py` | Group records and state, against `shared/group_records.json` |
| `test_group_api.py` | Group routes, including attacks |
| `test_group_hosts.py` | Three real server processes hosting one group |
| `test_group_analysis.py` | Group links in the analysis queue |
| `test_opencode.py` | OpenCode models, settings and fallback |
| `test_sync_pagination.py` | Delta sync paging |

The tests use temporary databases and need no API keys.

**App type check and link IDs:**

```bash
cd superbrain-app
npx tsc --noEmit
node scripts/check-link-ids.mjs
```

**Android unit tests** (JDK 17, after `npm ci`):

```bash
cd superbrain-app/android
./gradlew :app:testDebugUnitTest -PreactNativeArchitectures=x86_64
```

They cover the native outbox, link parsing, host addresses, delivery and alerts, and check the shared vectors.

**Launcher:**

```bash
cd superbrain-cli
npm run build
node --check bin/superbrain.js
node --check scripts/build.js
```

## Code layout

| Path | Contents |
|---|---|
| `backend/api.py` | HTTP API and analysis queue |
| `backend/main.py` | One analysis, from download to saved result |
| `backend/core/` | Database, AI router, link checking, URL guard |
| `backend/analyzers/`, `backend/instagram/` | Images, audio, music, text, YouTube, web pages, Instagram |
| `backend/groups/` | Group hosting |
| `superbrain-app/src/` | Screens, services and components (TypeScript) |
| `superbrain-app/android/.../mobile/outbox/` | Kotlin: identity key, background sending, share sheet, alerts |
| `shared/` | Test vectors |

More in the [code maps](docs/CODEMAPS/INDEX.md).

## Shared test vectors

The server, the app and the Android code each implement some of the same rules. The files in `shared/` keep them in step.

| File | Checked by |
|---|---|
| `link_ids.json`: which ID each link gets | Server (`test_link_ids.py`, `test_group_state.py`), app (`check-link-ids.mjs`), Android (`LinkParserTest.kt`) |
| `group_records.json`: signed records, requests and keys | Server (`test_group_state.py`), Android (`VectorsTest.kt`) |

If you change one of these rules, change every implementation and the vectors in the same pull request. `group_records.json` is generated:

```bash
backend/.venv/bin/python shared/make_group_records.py
```

For the group protocol, change [docs/GROUPS_PROTOCOL.md](docs/GROUPS_PROTOCOL.md) first, then the code.

## Line endings

Some files in `backend/` use CRLF line endings, including `api.py` and `main.py`. Keep them as they are, so that diffs show only your change. To list them:

```bash
git ls-files --eol backend | grep crlf
```

## Commits

Use [Conventional Commits](https://www.conventionalcommits.org/), as in `git log`:

```
feat(app): show group feeds
fix(backend): make several server processes work together
docs: define how groups are hosted
```

Common types are `feat`, `fix`, `docs`, `test`, `build`, `ci` and `chore`. Common scopes are `app`, `android`, `backend`, `server`, `groups`, `extension` and `docker`.

## Pull requests

- Branch from `main`, and keep each pull request to one change.
- Say what changed, why, and how you tested it. Add screenshots for UI changes.
- Add or update tests for behavior you change.
- Update the README and docs when settings, defaults, routes, commands or screens change.
- Never commit API keys, tokens, databases, personal addresses or local file paths.

# Security

## Supported versions

Only the [latest release](https://github.com/ShashwanthN/superbrain/releases/latest) gets security fixes.

## Reporting a problem

Report it privately through [GitHub private vulnerability reporting](https://github.com/ShashwanthN/superbrain/security/advisories/new). Do not open a public issue.

Include the version, how you run the server, the steps to reproduce and what an attacker gains. Do not include real tokens, keys or personal data. If the problem also affects [upstream SuperBrain](https://github.com/sidinsearch/superbrain), please say so.

## What to expect

This project has one maintainer, who handles reports on a best-effort basis. There is no guaranteed response time and no bounty. Fixes ship in a new release. You will be credited if you want to be.

## Notes for people who run a server

SuperBrain is built for you and people you trust. It is not hardened for running as a public service.

### The Access Token

- It is 8 characters (A to Z and 0 to 9) and gives **full control**: reading, exporting and deleting your library, changing AI keys and the Instagram login, and resetting the database.
- The server does not limit or block repeated wrong guesses.
- It is normally sent in the `X-API-Key` header. It is also accepted as a `?token=` URL parameter, which can end up in server or proxy logs.
- If it leaks, reset it with **Settings → Reset Access Token** in the app.

Some routes answer without it: `/`, `/ping`, `/status`, `/connect-info`, the API schema pages (`/docs`, `/redoc`, `/openapi.json`), files under `/static/`, and the group routes, which use signatures instead (a few of those are open to anyone).

### Network

- The server has no TLS of its own. Over plain HTTP, anyone on the path can read the token. Use HTTPS or a VPN such as Tailscale for any network you do not trust. The app does not stop you from using HTTP.
- `python start.py` tries to open a public tunnel (ngrok or localtunnel) each time it starts. The tunnel provider handles your traffic.
- The server refuses to fetch links that point to private or local network addresses.

### What leaves your server

- Captions, page text, images, video frames and audio go to the AI providers you configure. Audio from reels also goes to Shazam for music identification.
- Instagram, YouTube and web sites see requests from your server.
- If your server hosts a group, it may analyze links that other members share, using your AI keys. The default limit is 30 links a day; change it under **Settings → Server hosting**.

### What group members can see

- Shared links with their titles, summaries, tags, categories and thumbnails, who shared them and when, members' names and photos, and the addresses of the group's hosts.
- Not your library, transcripts, raw analysis, collection names or summaries you edited. Other people's links never use your Instagram login.
- Groups are **not end-to-end encrypted**. Every host keeps a full readable copy.
- A dishonest host can show wrong content inside a group it hosts, because phones do not check record signatures themselves. It cannot reach your other groups or your library.
- Anyone who gets a working invite link can join. Removing a member ends the group's invite links, but does not erase what that person already saw.
- A recovery code is your identity. Anyone who has it can act as you.

Full rules: [GROUPS_DESIGN.md](docs/GROUPS_DESIGN.md) and [GROUPS_PROTOCOL.md](docs/GROUPS_PROTOCOL.md).

### What is stored where

On the server, protect these files and your backups of them. Paths are relative to `backend/`; in Docker they are under `/app/`, and the database is in `/app/data/`.

| What | Where |
|---|---|
| Library | `superbrain.db` |
| Hosted groups | `groups.db`, next to the library |
| Access Token | `token.txt` (Docker: `config/token.txt`) |
| AI keys and Instagram password, in plain text | `config/.api_keys`, or environment variables |
| Instagram login session | `.instaloader_session` (Docker: `config/.instaloader_session`) |
| Server's group identity key | `config/server.key` |
| ngrok token | `config/ngrok_token.txt` |

On the phone:

- Your group identity key is encrypted with a key held in the Android Keystore.
- The server URL and Access Token are kept in the app's private storage. The copy used for background sending is also encrypted with the Keystore, but the app's own settings copy is not.
- Saved posts, group feeds and unsent links are in the app's private database.
- Android backup is turned off for the app.

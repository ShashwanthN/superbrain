<div align="center">

<img src="superbrain-app/assets/icon.png" width="110" alt="SuperBrain icon">

# SuperBrain

Save Instagram posts, YouTube videos and web pages from your phone. Your own server summarizes them.

[![CI](https://github.com/ShashwanthN/superbrain/actions/workflows/ci.yml/badge.svg)](https://github.com/ShashwanthN/superbrain/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/ShashwanthN/superbrain)](https://github.com/ShashwanthN/superbrain/releases/latest)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue)](LICENSE)
![Android 7+](https://img.shields.io/badge/Android-7%2B-3DDC84?logo=android&logoColor=white)
![Python 3.12](https://img.shields.io/badge/Python-3.12-3776AB?logo=python&logoColor=white)

[Download APK](https://github.com/ShashwanthN/superbrain/releases/latest/download/superbrain.apk) ·
[Quick start](#quick-start) ·
[Documentation](docs/README.md) ·
[Changelog](docs/CHANGELOG.md) ·
[Report a bug](https://github.com/ShashwanthN/superbrain/issues/new/choose)

</div>

> **This is a fork of [sidinsearch/superbrain](https://github.com/sidinsearch/superbrain).** Thank you to sidinsearch for building SuperBrain and releasing it as open source. Modified from upstream v2.0.1 since December 2026.
>
> The fork adds [Groups](#groups) (share what you save with friends, hosted on your own servers), an OpenCode provider with thinking levels, faster analyses, and reliability and security fixes. It is maintained separately, and upstream does not support it. Its app has its own application ID, so it installs next to upstream's.

## Screenshots

<div align="center">
<table>
  <tr>
    <td><img src="superbrain-app/assets/mockups/2.png" width="240" alt="Android share sheet with SuperBrain among the apps, sharing an Instagram reel link"></td>
    <td><img src="superbrain-app/assets/mockups/3.png" width="240" alt="Home screen with a search box, category filters and a grid of saved Instagram and YouTube posts"></td>
    <td><img src="superbrain-app/assets/mockups/4.png" width="240" alt="A saved Instagram reel with its category, title and AI summary"></td>
  </tr>
  <tr>
    <td><img src="superbrain-app/assets/mockups/5.png" width="240" alt="Post details with tags, the identified song and an Open in Instagram button"></td>
    <td><img src="superbrain-app/assets/mockups/6.png" width="240" alt="Search results for Travel in the saved posts"></td>
    <td><img src="superbrain-app/assets/mockups/7.png" width="240" alt="Library screen with Watch Later, Travel and Gym collections"></td>
  </tr>
</table>
</div>

<!-- Groups screenshots: this whole block can be deleted on its own. -->
<div align="center">
<h3>Groups</h3>
<table>
  <tr>
    <td><img src="docs/images/groups-list.png" width="240" alt="List of the groups you belong to"></td>
    <td><img src="docs/images/group-feed.png" width="240" alt="A group feed with links shared by members and their summaries"></td>
    <td><img src="docs/images/thinking-level.png" width="240" alt="OpenCode model settings with the thinking level choice"></td>
  </tr>
</table>
</div>

## Features

**Save**
- Share a link to SuperBrain from Instagram, YouTube, a browser or any app with a share button.
- Saves made while offline, or while the server is busy or restarting, are kept and retried.

**Understand**
- A title, summary, category and tags for each link.
- Speech transcription for videos and music identification for Instagram reels.
- YouTube videos are analyzed by Gemini directly from their URL.
- Several AI providers with automatic fallback.

**Find**
- Search titles, summaries and tags, and filter by category.
- Collections, including Watch Later with daily reminders.
- Export and import your library as JSON or ZIP.

**Share**
- Groups with friends, without accounts or a central service.

## How it works

The Android app sends links to a server that you run. The server downloads the content, asks an AI provider to analyze it and stores the result in SQLite. Groups are hosted by members' own servers.

```mermaid
flowchart LR
    app["SuperBrain app<br/>(Android)"]
    server["Your server<br/>API, queue, SQLite"]
    sources["Instagram, YouTube,<br/>web pages"]
    ai["AI providers<br/>Gemini, Groq, OpenRouter,<br/>OpenCode, Ollama"]
    hosts["Group hosts<br/>(members' servers,<br/>yours can be one)"]

    app -->|"links, with your Access Token"| server
    server -->|"downloads"| sources
    server -->|"analyzes with"| ai
    app <-->|"signed group shares and feeds"| hosts
    server <-->|"copies signed group records"| hosts
```

## Quick start

You need an Android phone (7.0 or newer), a computer or server that stays on, and at least one [AI key](#ai-providers).

### 1. Run the server

**With Docker** (linux/amd64 and linux/arm64):

```bash
docker run -d --name superbrain --restart unless-stopped \
  -p 5000:5000 \
  -v superbrain-data:/app/data -v superbrain-config:/app/config \
  -v superbrain-static:/app/static \
  -e GEMINI_API_KEY=your_key_here \
  ghcr.io/shashwanthn/superbrain-server:latest

docker exec superbrain cat /app/config/token.txt   # the Access Token for the app
```

Keep all three volumes. `/app/data` holds the databases. `/app/config` holds the Access Token, AI settings, the Instagram session and the server's group identity key. `/app/static` holds pictures from imported ZIP files.

**With Python, from a clone.** You need Python 3.10 or newer (3.12 is what CI and Docker use) and `ffmpeg`.

```bash
git clone https://github.com/ShashwanthN/superbrain.git
cd superbrain/backend
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
.venv/bin/python start.py
```

On Windows, use `.venv\Scripts\pip` and `.venv\Scripts\python`.

`start.py` runs a setup wizard the first time, then shows the Access Token and a QR code. **It also tries to open a public tunnel each time it starts** (ngrok if you set it up, otherwise localtunnel, which needs Node.js). To run without a tunnel:

```bash
.venv/bin/python -m uvicorn api:app --host 0.0.0.0 --port 5000
```

The Access Token is printed in the log and saved in `backend/token.txt`.

This fork publishes no npm package. The `superbrain-server` packages on npm belong to upstream and do not have the features added here.

### 2. Install the app

Download [`superbrain.apk`](https://github.com/ShashwanthN/superbrain/releases/latest/download/superbrain.apk) on your phone, allow your browser to install unknown apps, and open the file. Each [release](https://github.com/ShashwanthN/superbrain/releases) also has `superbrain.apk.sha256` to check the download.

### 3. Connect

In the app, open **Settings**, enter the **Server URL** (on the same Wi-Fi, `http://<server-ip>:5000`) and the **Access Token**, then tap **Connect**. If `start.py` showed a QR code, tap the QR icon on the Connection card and scan it instead.

Then share a link to SuperBrain.

## Reaching your server away from home

The server speaks plain HTTP. Do not open port 5000 to the internet as it is. Use one of these:

- **Tailscale or another VPN.** Install it on the server and the phone, and use the server's VPN address. Nothing is public. Friends can reach your groups only if they are on the same network.
- **HTTPS reverse proxy** on a server with a domain name. See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).
- **Tunnel.** `start.py` can use ngrok or localtunnel (`python start.py --ngrok` sets up ngrok). The address can change at each start, and the tunnel provider handles your traffic.

The Access Token gives full control of your server. Read [SECURITY.md](SECURITY.md) before you put it online.

## Groups

- **No accounts.** Your identity is a key made on your phone. A recovery code moves it to a new phone.
- **Who needs a server.** Creating a group needs one. Everyone else only needs the app. Any member with a server can also turn on **Host this group**.
- **Joining.** By invite link, QR code, or a request from someone you already share a group with.
- **Sharing.** Tap a group in Android's share sheet, with **Undo** in the notification, or pick up to 2 groups in the save panel.
- **Hosts.** Hosts copy signed records to each other, so a group keeps working while one of them is up. At least one needs an address the others can reach. Set it under **Settings → Server hosting**.
- **Privacy.** Members see the shared links, summaries, names and the hosts' addresses. Hosts store the group unencrypted, so only invite people you trust.

Details: [design](docs/GROUPS_DESIGN.md) and [protocol](docs/GROUPS_PROTOCOL.md).

## AI providers

Set keys in the app under **Settings → AI Providers**, in the setup wizard, or as environment variables. You do not need all of them. Gemini is a good first choice because it covers text, images and YouTube.

| Provider | Variable | Used for | Notes |
|---|---|---|---|
| Google Gemini | `GEMINI_API_KEY` | Text, images, YouTube | Free tier: [aistudio.google.com](https://aistudio.google.com) |
| Groq | `GROQ_API_KEY` | Text, images, transcription | Free tier: [console.groq.com](https://console.groq.com) |
| OpenRouter | `OPENROUTER_API_KEY` | Text, images | Has free models: [openrouter.ai](https://openrouter.ai) |
| OpenCode | `OPENCODE_API_KEY` | Text, images | **Paid**: [opencode.ai/console](https://opencode.ai/console) |
| Ollama | none | Text, images | Local. Needs `pip install ollama` in the server's environment, so it does not work in the Docker image as published |

**Model router.** Text goes to Groq, Gemini, OpenRouter, then Ollama. Images go to Gemini, Groq, OpenRouter, then Ollama. The router adjusts the order by measured response time. A failing model is skipped for 5 minutes, or 30 after a rate limit. Transcription uses Groq Whisper, then local Whisper if the setup wizard installed it (not on ARM, not in the Docker image).

**OpenCode.** It is billed, through Zen credits or a Go subscription, so nothing is sent to it until you choose a model. In **Settings → AI Providers**, save the key, pick **Zen** or **Go**, choose a model for text, images or both, and optionally a **Thinking level** (higher levels are slower and cost more). A chosen model is tried before the other providers.

- OpenCode [describes Go](https://opencode.ai/docs/go) as being for coding agents and monitors its traffic for abuse. SuperBrain is not a coding agent, so Zen is the safer choice.
- Zen's free models are not listed, because OpenCode serves them only to its own client.
- Models that train on your data are refused unless you allow them in your OpenCode privacy settings. The app marks them.

## Instagram login

YouTube and web pages need no login. Instagram works without one for some public posts, but it often rate-limits or refuses anonymous downloads.

A login makes downloads more reliable. **Use a secondary account, not your main one.** Instagram may restrict accounts that are used by automated tools. Add it in the app under **Settings → Instagram**, in the setup wizard, or with `python instagram/instagram_login.py` in `backend/` (handles two-factor login). The server stores it in plain text. Links that other people share in a group never use your login.

## Repository layout

| Folder | Contents |
|---|---|
| `backend/` | Python server (FastAPI): API, analyzers, AI router, group hosting |
| `superbrain-app/` | Android app: React Native (Expo) and native Kotlin |
| `shared/` | Test vectors that server, app and Android must agree on |
| `superbrain-cli/` | Node launcher that runs the server from a clone |
| `superbrain-extension/` | Chrome extension for bulk import of Instagram saves |
| `docs/` | Guides and references |

## Documentation

- [Documentation index](docs/README.md)
- [Quick start](docs/QUICKSTART.md) and [deployment](docs/DEPLOYMENT.md)
- [Technical reference](docs/TECHNICAL_REFERENCE.md), including the HTTP API. A running server also serves its API schema at `/openapi.json`
- [Code maps](docs/CODEMAPS/INDEX.md)

## Building from source

**App.** Needs Node.js 22, JDK 17 and the Android SDK.

```bash
cd superbrain-app
npm ci
cd android
./gradlew :app:assembleRelease
```

The APK is written to `app/build/outputs/apk/release/app-release.apk`. Without a release keystore it is signed with the debug key, so it cannot update an install from the releases page. Never run `expo prebuild`: it overwrites the native code in `android/`.

**Docker image.**

```bash
cd backend
cp .env.example .env      # add your keys
docker compose up -d --build
docker exec superbrain-api cat /app/config/token.txt
```

## Contributing

Bug reports and pull requests are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md), and follow the [code of conduct](CODE_OF_CONDUCT.md). Report security problems [privately](SECURITY.md).

## License

[GNU Affero General Public License v3.0](LICENSE) (`AGPL-3.0-only`). You may use, change and share SuperBrain, including commercially. If you distribute a modified version, or let others use one over a network, you must offer them its source under the same license.

## Credits

- [SuperBrain](https://github.com/sidinsearch/superbrain) was created by [sidinsearch](https://github.com/sidinsearch), with help from upstream's contributors. Most of the screenshots above are upstream's.
- This fork is maintained by [ShashwanthN](https://github.com/ShashwanthN).
- It builds on [Instaloader](https://instaloader.github.io/), [ShazamIO](https://github.com/shazamio/ShazamIO), [Whisper](https://github.com/openai/whisper), [FastAPI](https://fastapi.tiangolo.com/) and [Expo](https://expo.dev/).

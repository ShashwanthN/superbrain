# Quick Start

Set up the SuperBrain backend, connect the Android app, and save your first link.

## Prerequisites

- **Android phone** (for the APK) or **Android SDK + JDK 17** (to build from source)
- **Docker** (easiest backend setup) or **Python 3.10+** and **ffmpeg** (local Python setup)
- **Node.js 20+** (only if running the `superbrain-cli` launcher or building the app)
- At least one AI provider API key (Gemini has a generous free tier)

## 1. Start the backend

### Option A: Prebuilt Docker image (fastest)

```bash
docker run -d --name superbrain --restart unless-stopped \
  -p 5000:5000 \
  -v superbrain-data:/app/data -v superbrain-config:/app/config \
  -v superbrain-static:/app/static \
  -e GEMINI_API_KEY=your_key_here \
  ghcr.io/shashwanthn/superbrain-server:latest

docker exec superbrain cat /app/config/token.txt   # Access Token for the app
```

All three volumes are required: `/app/data` holds the SQLite databases (`superbrain.db` and `groups.db`) and `/app/config` holds the Access Token, AI settings, and the server's group identity key. `/app/static` holds pictures from imported ZIP files.

Verify the server is up:

```bash
curl http://localhost:5000/ping
```

### Option B: Docker Compose from source

```bash
git clone https://github.com/ShashwanthN/superbrain.git
cd superbrain/backend
cp .env.example .env
# Add GEMINI_API_KEY (and optional GROQ_API_KEY, OPENROUTER_API_KEY, OPENCODE_API_KEY)
docker compose up -d --build
```

The service and container name are both `superbrain-api`.

### Option C: Local Python

Linux / macOS:

```bash
git clone https://github.com/ShashwanthN/superbrain.git
cd superbrain/backend
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
python start.py
```

Windows (PowerShell):

```powershell
git clone https://github.com/ShashwanthN/superbrain.git
cd superbrain\backend
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
python start.py
```

`start.py` walks through creating the environment, installing dependencies, adding AI keys and optional Instagram credentials, setting up optional Ollama/Whisper/ngrok, and generating `backend/token.txt`.

### Option D: `superbrain-cli` launcher (from a clone)

This fork publishes no npm package. The `superbrain-server` and `@sidinsearch/superbrain-server` packages on npm belong to upstream and do not contain this fork's features.

```bash
git clone https://github.com/ShashwanthN/superbrain.git
cd superbrain/superbrain-cli
npm run build
node bin/superbrain.js
```

## 2. Get AI provider keys

You only need one key to start. Gemini is recommended as a starting point.

| Provider | Env / key name | Where to get it |
|---|---|---|
| **Google Gemini** | `GEMINI_API_KEY` (`GOOGLE_API_KEY` also accepted) | [aistudio.google.com](https://aistudio.google.com) |
| **Groq** | `GROQ_API_KEY` | [console.groq.com](https://console.groq.com) |
| **OpenRouter** | `OPENROUTER_API_KEY` | [openrouter.ai](https://openrouter.ai) |
| **OpenCode** (paid) | `OPENCODE_API_KEY` | [opencode.ai/console](https://opencode.ai/console) — pick a Zen or Go model in the app under Settings → AI Providers |
| **Ollama** (local) | *(none)* | [ollama.com](https://ollama.com) — recommended model: `qwen3-vl:4b` |

## 3. Install and connect the Android app

1. Download `superbrain.apk` from the [latest release](https://github.com/ShashwanthN/superbrain/releases/latest/download/superbrain.apk) (or build from `superbrain-app/android/` — see [DEPLOYMENT.md](DEPLOYMENT.md#android-app-builds)).
2. Install the APK on your phone. It uses application ID `com.superbrain.groups`, so it installs alongside upstream's app.
3. Open **Settings** in the app and enter:
   - **Server URL** (for example `http://<your-computer-lan-ip>:5000` on the same Wi-Fi, or your HTTPS tunnel/domain address for remote access)
   - **Access Token** (the 8-character code from `/app/config/token.txt` in Docker, or `backend/token.txt` locally)
4. Verify the connection and share any Instagram, YouTube, or web URL to SuperBrain.

> On an Android emulator talking to a backend on the host machine, use `http://10.0.2.2:5000`.

## Troubleshooting

### Backend won't start

```bash
docker ps
docker logs superbrain           # prebuilt image
docker compose logs superbrain-api   # docker compose from source
```

### App cannot reach the backend

- Confirm the server responds with `curl http://localhost:5000/ping`.
- Do not use `localhost` on a physical phone; use your server's LAN IP or public HTTPS URL.
- Ensure port `5000` is allowed through the host firewall.

### Auth error (401)

- Check the token matches `/app/config/token.txt` (Docker) or `backend/token.txt` (local).
- Use the `X-API-Key` header when testing with `curl`:

```bash
curl -H "X-API-Key: YOUR_TOKEN" http://localhost:5000/health
```

### API docs

FastAPI serves interactive docs at `http://localhost:5000/docs` and `http://localhost:5000/redoc`.

## Next steps

- [DEPLOYMENT.md](DEPLOYMENT.md) — Hosting options, systemd, HTTPS reverse proxy, backups, and APK builds
- [TECHNICAL_REFERENCE.md](TECHNICAL_REFERENCE.md) — Complete HTTP API table, notifications, configuration, and developer guide
- [GROUPS_DESIGN.md](GROUPS_DESIGN.md) — Sharing links with friends using member-hosted groups
- [../CONTRIBUTING.md](../CONTRIBUTING.md) — Contributing guidelines
- [../SECURITY.md](../SECURITY.md) — Security policy and vulnerability reporting

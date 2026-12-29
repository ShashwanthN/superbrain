# superbrain-server

One-command installer and launcher for the SuperBrain backend.

A self-hosted AI-powered second brain for Android - save Instagram posts, YouTube videos, and web pages directly from the share sheet, have them automatically analysed by AI, and rediscover them with intelligent search, collections, and smart notifications.

## Features Included in This Server

- **Multi-provider AI Router**: Automatic load-balancing across Groq, Google Gemini, OpenRouter, and local Ollama, plus an optional OpenCode model of your choice.
- **Background Music Identification**: Automatic detection of background tracks from Instagram Reels (powered by Shazam).
- **Audio Transcription**: Groq Whisper API (cloud) with local OpenAI Whisper as an offline fallback.
- **Docker Support**: Containerized, reproducible deployment ready for servers.
- **Native YouTube & Web Analysis**: Scrapes and analyzes content intelligently without messy manual downloads.

## Install and Run

This fork publishes no npm package. Run the launcher from a clone of this repository:

```bash
git clone https://github.com/ShashwanthN/superbrain.git
cd superbrain/superbrain-cli
npm run build
node bin/superbrain.js
```

`npm run build` copies the server files from `backend/` into `superbrain-cli/payload/`. The launcher then unpacks `payload/` into `~/.superbrain-server`, sets up Python, and starts the server.

> **Note:** The npm packages `superbrain-server` and `@sidinsearch/superbrain-server` belong to upstream ([sidinsearch/superbrain](https://github.com/sidinsearch/superbrain)) and contain upstream's server, without this fork's features. Do not use them for this fork.

## What It Does on First Run

1. Unpacks backend files into `~/.superbrain-server`
2. Creates an isolated Python virtual environment
3. Installs Python dependencies
4. Runs interactive setup (AI keys, optional Instagram, token)
5. Starts the backend API server

## Requirements

| Dependency | Version |
|------------|---------|
| Node.js    | 20+     |
| Python     | 3.10+   |
| ffmpeg     | latest  |

## Commands

Run these from `superbrain-cli/` after `npm run build`:

```bash
# Start server
node bin/superbrain.js

# Show connection QR code & running server info
node bin/superbrain.js status

# Configure Ngrok tunnel
node bin/superbrain.js ngrok

# Open interactive reset menu
node bin/superbrain.js reset

# Full reset (destructive)
node bin/superbrain.js reset --all

# Show help
node bin/superbrain.js --help
```

## Default Runtime Location

The backend is permanently installed under your user home directory:

- **Windows**: `%USERPROFILE%\.superbrain-server`
- **macOS / Linux**: `~/.superbrain-server`

## Connect Mobile App

After the backend starts:

1. Copy the **Access Token** shown in the backend console.
2. Open the SuperBrain app **Settings**.
3. Enter your server IP/URL and the Access Token.

## Troubleshooting

### Python Not Found

Install Python 3.10+ and verify:

```bash
python --version
```

> On Windows, `py -3 --version` should also work.

### Backend Not Reachable from Phone

If you are not on the same local network, expose the local port with Ngrok:

```bash
ngrok http 5000
```

Use the generated HTTPS URL in the app's Settings.

## Links

- **GitHub Repository**: [ShashwanthN/superbrain](https://github.com/ShashwanthN/superbrain)
- **Main Project Docs**: [README](https://github.com/ShashwanthN/superbrain#readme)
- **Upstream**: [sidinsearch/superbrain](https://github.com/sidinsearch/superbrain)
- **npm packages (upstream only)**: [superbrain-server](https://www.npmjs.com/package/superbrain-server), [@sidinsearch/superbrain-server](https://www.npmjs.com/package/@sidinsearch/superbrain-server)

## License

AGPL-3.0-only. This CLI wrapper is part of SuperBrain, a fork of [sidinsearch/superbrain](https://github.com/sidinsearch/superbrain).
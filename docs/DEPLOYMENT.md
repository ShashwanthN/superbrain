# Deployment Guide

Options and operational tasks for running SuperBrain on your own hardware or a server.

## Hosting options

The backend runs anywhere with Python 3.10+ (or Docker).

| Platform | Typical cost | Notes |
|---|---|---|
| **Home PC / laptop** | Free | Use ngrok or a reverse proxy to expose; disable sleep/hibernate |
| **Raspberry Pi** | One-time hardware | Low-power always-on home server |
| **AWS EC2** | Free tier eligible | `t2.micro` handles personal use |
| **DigitalOcean** | Low monthly VPS | Basic droplet |
| **Hetzner** | Low monthly VPS | Fast EU-based VPS |
| **Google Cloud Run** | Pay-per-use | Serverless container hosting |

For cloud hosting, expose the backend behind HTTPS (recommended) or open port `5000` in your firewall and point the app at your server's public URL.

## Pre-deployment checklist

- Set at least one AI provider key (`GEMINI_API_KEY` recommended).
- Keep `.env`, `config/.api_keys`, `token.txt`, and `config/server.key` out of version control.
- Restrict `ALLOWED_ORIGINS` if serving browser clients (empty defaults to `*` for mobile app compatibility).
- Put HTTPS in front of the backend when exposing it to the internet.
- Back up both `superbrain.db` and `groups.db`, plus `config/server.key` if you host groups.

## Backend deployment

### Option 1: Prebuilt Docker image (GHCR)

Multi-arch images (`linux/amd64`, `linux/arm64`, Python 3.12) are published to `ghcr.io/shashwanthn/superbrain-server` with tags `latest`, `2.1.0`, `2.1`, and `main`.

```bash
docker run -d --name superbrain --restart unless-stopped \
  -p 5000:5000 \
  -v superbrain-data:/app/data -v superbrain-config:/app/config \
  -v superbrain-static:/app/static \
  -e GEMINI_API_KEY=your_key_here \
  ghcr.io/shashwanthn/superbrain-server:latest

# Read the generated Access Token for the Android app
docker exec superbrain cat /app/config/token.txt
```

Mount all three volumes:
- `/app/data` stores `superbrain.db` and `groups.db`.
- `/app/config` stores `token.txt`, AI settings (`model_rankings.json`, `opencode_*.json`, `openrouter_free_models.json`, `.api_keys`), and `server.key` (the server's Ed25519 identity key for Groups).
- `/app/static` stores pictures from imported ZIP files.

Useful commands:

```bash
curl http://localhost:5000/ping
docker logs -f superbrain
docker stop superbrain && docker rm superbrain
```

### Option 2: Docker Compose from source

```bash
cd backend
cp .env.example .env
# Edit .env with your API keys and optional settings
docker compose up -d --build
```

Useful commands:

```bash
docker compose ps
docker compose logs -f superbrain-api
docker compose restart
docker compose down
```

Note that `backend/Dockerfile` configures `HEALTHCHECK` against `/ping` (unauthenticated). `backend/docker-compose.yml` currently checks `/health`, which requires `X-API-Key`; if Compose reports the container as unhealthy with HTTP 401, verify liveness via `curl http://localhost:5000/ping` or override `healthcheck` to call `/ping`.

### Option 3: systemd service (Linux)

Create `/etc/systemd/system/superbrain.service`:

```ini
[Unit]
Description=SuperBrain API
After=network.target

[Service]
Type=simple
User=superbrain
WorkingDirectory=/opt/superbrain/backend
Environment="ENVIRONMENT=production"
ExecStart=/opt/superbrain/backend/.venv/bin/python -m uvicorn api:app --host 0.0.0.0 --port 5000 --workers 2
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

Enable and start:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now superbrain
sudo systemctl status superbrain
sudo journalctl -u superbrain -f
```

### Option 4: Direct Python

```bash
cd backend
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
ENVIRONMENT=production python -m uvicorn api:app --host 0.0.0.0 --port 5000 --workers 2
```

Multiple uvicorn workers coordinate automatically using file locks (`superbrain-locks/` and `groups-locks/`). Only one process runs the queue worker, and resetting the Access Token applies across all workers via `TOKEN_FILE`.

### Health checks

```bash
# Unauthenticated liveness check (no DB)
curl http://localhost:5000/ping

# Unauthenticated server status
curl http://localhost:5000/status

# Authenticated health check (includes DB stats)
curl -H "X-API-Key: YOUR_TOKEN" http://localhost:5000/health
```

## Reverse proxy and HTTPS

Place Nginx (or Caddy/Traefik) in front of port `5000` when exposing the server on the internet.

```nginx
upstream superbrain_backend {
    server 127.0.0.1:5000;
}

server {
    listen 80;
    server_name superbrain.example.org;
    return 301 https://$server_name$request_uri;
}

server {
    listen 443 ssl http2;
    server_name superbrain.example.org;

    ssl_certificate /etc/letsencrypt/live/superbrain.example.org/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/superbrain.example.org/privkey.pem;

    add_header Strict-Transport-Security "max-age=31536000" always;
    add_header X-Frame-Options "DENY" always;
    add_header X-Content-Type-Options "nosniff" always;

    client_max_body_size 10m;

    location / {
        proxy_pass http://superbrain_backend;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_connect_timeout 60s;
        proxy_send_timeout 120s;
        proxy_read_timeout 120s;
    }
}
```

Obtain a certificate with Certbot:

```bash
sudo certbot certonly --nginx -d superbrain.example.org
```

If this server hosts Groups, set its public HTTPS origin in the app under **Settings → Server hosting** (or via `PUT /host`).

## Backups and updates

### Back up data

With SQLite in WAL mode, use SQLite's online backup command rather than copying an active file directly:

```bash
# Prebuilt Docker image
docker exec superbrain python -c "import sqlite3; s=sqlite3.connect('/app/data/superbrain.db'); d=sqlite3.connect('/app/data/superbrain.db.backup'); s.backup(d); d.close(); s.close()"
docker exec superbrain python -c "import sqlite3; s=sqlite3.connect('/app/data/groups.db'); d=sqlite3.connect('/app/data/groups.db.backup'); s.backup(d); d.close(); s.close()"
```

Also back up `/app/config` (especially `token.txt`, `.api_keys`, and `server.key` for group host identity). You can also export your library as JSON or ZIP via `GET /export` (or **Settings → Data Import/Export** in the app).

### Update

Prebuilt Docker image:

```bash
docker pull ghcr.io/shashwanthn/superbrain-server:latest
docker stop superbrain && docker rm superbrain
# Re-run the docker run command above with the same volume names
```

Docker Compose from source:

```bash
git pull origin main
cd backend
docker compose build --no-cache
docker compose up -d
curl http://localhost:5000/ping
```

## Android app builds

The Android app uses application ID `com.superbrain.groups` (Kotlin/Java package stays `com.superbrain.mobile`), so it installs alongside upstream's app (`com.superbrain.mobile`).

> Never run `expo prebuild`. The native project in `superbrain-app/android/` is edited by hand and would be overwritten.

### Download a release APK

Download `superbrain.apk` (and its checksum `superbrain.apk.sha256`) from [Releases](https://github.com/ShashwanthN/superbrain/releases):

- Stable link: `https://github.com/ShashwanthN/superbrain/releases/latest/download/superbrain.apk`

### Build locally with Gradle

Requires JDK 17 and the Android SDK.

```bash
cd superbrain-app
npm install
cd android
./gradlew :app:testDebugUnitTest :app:assembleRelease
```

Output APK: `superbrain-app/android/app/build/outputs/apk/release/app-release.apk`.

### Build with EAS

```bash
cd superbrain-app
eas build --platform android --profile preview --non-interactive
```

## Troubleshooting

| Problem | Check |
|---|---|
| Port `5000` already in use | `lsof -i :5000` and stop the conflicting process, or change `API_PORT` |
| `401 Invalid Access Token` | Confirm `X-API-Key` matches `/app/config/token.txt` or `backend/token.txt` |
| SQLite integrity check | `python -c "import sqlite3; c=sqlite3.connect('superbrain.db'); print(c.execute('PRAGMA integrity_check').fetchall())"` |
| Memory usage high | Inspect `docker stats` and check leftover files in `temp/` |
| Group hosts cannot reach each other | Confirm each reachable host has a public HTTPS address (or `GROUPS_ALLOW_LOCAL=1` for local testing only) |

## Security

- Run the server behind HTTPS when accessible outside a private network.
- Restrict firewall access to port `5000` if using a reverse proxy.
- Use a secondary/dedicated Instagram account if configuring Instagram credentials.
- Report vulnerabilities privately through [GitHub Security Advisories](https://github.com/ShashwanthN/superbrain/security/advisories/new). See [../SECURITY.md](../SECURITY.md).

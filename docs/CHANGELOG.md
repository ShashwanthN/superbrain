# Changelog

All notable changes to SuperBrain will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **OpenCode Provider**: Use OpenCode Zen or Go for summaries and image analysis. Choose the plan and models, and refresh the model list, under Settings → AI Providers.
- **CLI status Command**: Run 'superbrain-server status' (or 'update') to show server QR code and URLs instantly and safely without crashing on startup port conflicts.
- **Mobile Retry Queue Screen**: A dedicated screen in Settings to see failed analyses, allowing you to directly delete stuck processing items using a new 'DELETE /queue/{shortcode}' endpoint.
- **Groups (hosting)**: Members' SuperBrain servers host groups together in their own SQLite file (`groups.db`) and copy signed records to each other, so a group keeps working while any host is up. There is nothing extra to install and no accounts. See `docs/GROUPS_DESIGN.md` and `docs/GROUPS_PROTOCOL.md`.
- **Groups (server)**: Hosts analyse links shared in their groups through the existing queue (`/host` and `/g/v1` routes). Links analysed only for a group stay out of your library unless you save them. Edited text is never sent, only the AI's original, and other people's links never use your Instagram login.
- **Groups (app)**: Create a key-based profile with a recovery code, create or join groups by invite link, QR code, or a request from someone you already share a group with, and share links to up to 2 groups per save. Group feeds, invites, requests, blocking, server hosting settings and "Save to my brain" are in the app.
- **One-Tap Sharing**: Groups appear in Android's share sheet. A tap saves the link without opening the app, and the notification has an Undo button.
- **Group Alerts**: Notifications for new group posts and requests, checked about every 15 minutes. Groups can be muted.
- **Undo a Save**: The save panel can take back what it just saved. A link you already had stays in your library.
- **Already-Saved Header**: `/analyze` says whether you already had the link (`X-SuperBrain-Already-Saved`).
- **Analyze Without Waiting**: `/analyze` accepts `"wait": false` to queue a link and answer at once.
- **Thinking Level**: Choose how long an OpenCode model thinks, separately for summaries and images, from the levels that model supports.

### Security
- **Signed Group Records and Replies**: Group records and requests are Ed25519-signed and verified, and replies from group hosts are signed so another server taking over an old address can't pose as them. Strangers' large image uploads are refused before reading the body, and removing someone ends the group's invite links. After a security review: ended invites can't be used by posing as a new host, a host only has a say about the groups it hosts, and an invite link can't change a group's addresses without asking.
- **Stored Keys (app)**: The person's identity key and the background sender's copy of the access token are encrypted with Android's Keystore.
- **Access Token Leak**: `/connect-info` no longer returns the access token in any environment.
- **Private Address Links**: Links, redirects and thumbnails that lead to private or local network addresses are refused. Page downloads ignore proxy environment variables.

### Fixed & Changed
- **Lost Saves (server)**: Links sent while the server is busy stay queued, scheduled retries are kept, and failed queue items are tried up to 3 times.
- **Lost Saves (app)**: Shared links are stored first and resent until the server confirms it has them. Links the server gave up on now show as failed instead of analyzing forever.
- **Background Sending (app)**: Links are sent by native Android code, so they arrive even if the app is closed or was offline.
- **Share Panel**: It always opens the link that was just shared. Before, it could show and save the previous one.
- **Web Page IDs**: The app and server now give web pages the same ID, so they show up in collections. Existing collections are repaired after a sync.
- **Refused Text Model (server)**: If OpenCode refuses the chosen text model, the chosen image model writes the summary. Before, such links were retried every hour without ever finishing.
- **Late Group Summaries (server)**: A group post marked as failed gets its summary once your own save of the link has worked. The server also remembers where Instagram share links lead, and tries again after a minute when one can't be opened.
- **Faster Analysis (server)**: Images, speech, music and text of an Instagram post are analysed at the same time, and music recognition stops after a minute. An analysis may take 20 minutes instead of 10, for slow downloads.
- **Failure Reasons (server)**: The log says why a queued analysis failed, instead of always "Quota exhausted". A download that stops receiving data is given up after a minute.
- **Re-analysis**: A failed re-analysis no longer loses the post. The old version stays until the new one is saved.
- **Several Server Processes**: Only one process runs the queue, and another takes over if it dies. Processes no longer take over each other's analyses.
- **Access Token Reset**: A reset now applies to every server process at once.
- **Stopping an Analysis**: Deleting a post or its queue entry stops the analysis whichever process runs it. An analysis also stops with its server and is redone at the next start.
- **Links With Text**: Sharing a link followed by other text now saves the link itself, not the whole text.
- **UI Performance**: Resolved 15-20s navigation freezes when navigating to Settings or Library screens by returning cached data instantly and pushing blocking calls to the background.
- **UI Fix**: Fixed a visual bug where the 'Analyzing...' placeholder cards on the Home Screen were erroneously deleted from the feed after using the Share Intent.
- **Visual Polish**: Converted remaining text emojis (brain, heart) in app screens to native Ionicons.

## [Unreleased]

### Added
- **CLI status Command**: Run 'superbrain-server status' (or 'update') to show server QR code and URLs instantly and safely without crashing on startup port conflicts.
- **Mobile Retry Queue Screen**: A dedicated screen in Settings to see failed analyses, allowing you to directly delete stuck processing items using a new 'DELETE /queue/{shortcode}' endpoint.

### Fixed & Changed
- **UI Performance**: Resolved 15-20s navigation freezes when navigating to Settings or Library screens by returning cached data instantly and pushing blocking calls to the background.
- **UI Fix**: Fixed a visual bug where the 'Analyzing...' placeholder cards on the Home Screen were erroneously deleted from the feed after using the Share Intent.
- **Visual Polish**: Converted remaining text emojis (brain, heart) in app screens to native Ionicons.

## [1.0.0] - 2026-03-31

### ✨ Added

#### Backend
- **Production-Grade Configuration System**
  - Comprehensive `config_settings.py` with environment-based settings
  - Development, production, and custom environment support
  - Secure credential management via environment variables
  - Database connection pooling and optimization

- **Enhanced Docker Support**
  - Multi-stage Docker build for optimized image size
  - Production-ready docker-compose configuration
  - Health checks and resource limits
  - Volume management for persistence
  - Non-root user execution for security

- **Improved Error Handling**
  - Centralized error handling middleware
  - Comprehensive logging system
  - Request/response validation
  - Graceful degradation on API failures

- **API Improvements**
  - RESTful endpoint design
  - Request/response validation with Pydantic
  - CORS configuration for mobile apps
  - Rate limiting support
  - API health check endpoints

- **Database Enhancements**
  - SQLite WAL mode for concurrent access
  - Proper indexing on frequently queried columns
  - Transaction management
  - Database migration support

#### Mobile App (Android)
- **Enhanced UI/UX**
  - Comprehensive animated transitions
  - Fade, scale, and slide animations
  - Spring-based button interactions
  - Smooth screen navigation

- **Production Theme System**
  - Dark theme with multiple color palettes
  - Category-based color coding
  - Consistent spacing and typography
  - Shadow and elevation system
  - Responsive design patterns

- **Reusable Component Library**
  - Animated Button component with variants
  - Card component with shadow effects
  - Badge component for tags
  - Toast/Alert component with animations
  - Modal overlay with transitions
  - Loading spinner with rotation animation
  - Gradient container support

- **Navigation Improvements**
  - Deep linking support
  - Screen transition animations
  - Gesture-based navigation
  - Stack-based navigation hierarchy
  - Proper screen initialization

- **Notifications**
  - Push notification integration
  - Watch later reminders
  - Error notifications
  - Status updates

#### Development & Deployment
- **GitHub Ready**
  - Comprehensive `.gitignore` covering all platforms
  - Contributing guidelines (CONTRIBUTING.md)
  - Security policy (SECURITY.md)
  - Production deployment guide (DEPLOYMENT.md)

- **Code Quality**
  - ESLint configuration for TypeScript
  - Prettier formatting
  - Type safety with TypeScript strict mode
  - Angular configuration optimization

- **Documentation**
  - Detailed API documentation
  - Architecture diagrams
  - Setup instructions
  - Troubleshooting guide
  - Quick reference guide

- **CI/CD Foundation**
  - GitHub Actions workflow ready
  - Docker build automation
  - Test automation framework

### 🔧 Changed

- **Improved Dockerfile**
  - Multi-stage build reduces image size by ~40%
  - Security hardening with non-root user
  - Smaller base image (python:3.11-slim)
  - Proper dependency layer caching
  - Health check endpoint

- **Updated Dependencies**
  - FastAPI 0.111+ for better performance
  - Python 3.11 for latest features
  - React Native 0.81 with improvements
  - Expo SDK 54 with better integration

- **Database Connection**
  - Optimized connection pooling
  - WAL mode enabled for SQLite
  - Improved concurrent access

- **API Response Format**
  - Standardized error responses
  - Consistent status codes
  - Detailed error messages for debugging

### 🔒 Security

- **Environment Variables**
  - API keys managed via `.env` file
  - Never committed to version control
  - `.env.example` for configuration template

- **CORS Security**
  - Restricted to specific origins in production
  - Disabled HTTP headers for sensitive info
  - Credential-based request support

- **Database**
  - Parameterized queries to prevent SQL injection
  - Input validation on all endpoints
  - Type-safe database operations

- **Container Security**
  - Non-root user execution
  - Read-only root filesystem support
  - Capability dropping
  - Security options enforcement

### 🐛 Fixed

- Memory leaks in animation loops (properly cleaned up)
- Database connection pooling issues
- CORS headers not being sent correctly
- API key validation bypasses
- Improper cleanup of listeners in React components

### ⚡ Performance

- Database queries optimized with proper indices
- Reduced Docker image size by 40%
- Improved animation frame rate (60fps)
- Optimized list rendering with lazy loading
- Connection pooling for API requests

### 📚 Documentation

- Added DEPLOYMENT.md with complete deployment guide
- Created CONTRIBUTING.md for contributors
- Added SECURITY.md for security policies
- Enhanced README with quick start
- Added API reference documentation
- Created troubleshooting guide

### 🏗️ Project Structure

```
superbrain/
├── backend/               # Python FastAPI backend
│   ├── api.py            # Main API endpoints
│   ├── main.py           # Analysis coordinator
│   ├── config_settings.py # Production configuration
│   ├── analyzers/        # Content analyzers
│   ├── core/             # Core modules
│   ├── Dockerfile        # Production Docker setup
│   ├── docker-compose.yml # Multi-service orchestration
│   ├── requirements.txt   # Python dependencies
│   ├── .env.example      # Environment template
│   └── start-docker-prod.sh # Production startup
│
├── superbrain-app/        # React Native Android app
│   ├── App.tsx           # Main app component
│   ├── src/
│   │   ├── screens/      # Screen components
│   │   ├── services/     # API services
│   │   ├── components/   # Reusable UI components
│   │   ├── theme/        # Theme & styling
│   │   └── types/        # TypeScript types
│   ├── android/          # Android native code
│   ├── package.json      # Node dependencies
│   └── tsconfig.json     # TypeScript config
│
├── docs/                  # Documentation
├── DEPLOYMENT.md         # Deployment guide
├── CONTRIBUTING.md       # Contributing guidelines
├── SECURITY.md          # Security policy
├── README.md            # Project overview
└── .gitignore           # Git ignore patterns
```

---

## Install Guides

### Backend

```bash
cd backend
python -m venv venv
source venv/bin/activate  # Windows: venv\Scripts\activate
pip install -r requirements.txt
cp .env.example .env
# Edit .env with your values
python -m uvicorn api:app --reload
```

### Frontend

```bash
cd superbrain-app
npm install
npx expo start
# Press 'a' for Android
```

### Docker (Production)

```bash
cd backend
docker-compose up -d
```

---

## Known Issues & Limitations

### Current Limitations

1. **Single-User Only**: No user authentication system (designed for personal use)
2. **SQLite Database**: Not suitable for high-concurrency (consider PostgreSQL for scaling)
3. **Basic Rate Limiting**: Per-IP only (implement per-user for multi-tenant)
4. **No Data Encryption**: Database stored unencrypted (enable filesystem encryption)

### Planned Improvements

- [ ] Multi-user support with authentication
- [ ] PostgreSQL database migration option
- [ ] Per-user rate limiting
- [ ] Data encryption at rest
- [ ] Enhanced search capabilities
- [ ] Advanced analytics dashboard
- [ ] iOS app version
- [ ] Web interface

---

## Migration Guide

### From v0.x to v1.0

The upgrade maintains backward compatibility. Follow these steps:

1. **Backup your database**
   ```bash
   cp backend/superbrain.db backend/superbrain.db.backup
   ```

2. **Update code**
   ```bash
   git pull origin main
   ```

3. **Update environment**
   ```bash
   cp backend/.env.example backend/.env.updated
   diff backend/.env backend/.env.updated  # Compare
   # Merge new settings into your .env
   ```

4. **Rebuild containers**
   ```bash
   docker-compose build --no-cache
   docker-compose up -d
   ```

5. **Verify health**
   ```bash
   curl http://localhost:5000/health
   ```

---

## Support

- 📖 [Documentation](docs/)
- 🐛 [Report Bug](https://github.com/sidinsearch/superbrain/issues)
- 💡 [Request Feature](https://github.com/sidinsearch/superbrain/issues)
- 🔒 [Security](SECURITY.md)
- 📋 [Deployment](DEPLOYMENT.md)

---

## License

This project is licensed under the AGPL-3.0 License - see [LICENSE](LICENSE) file for details.

---

**Last Updated**: March 31, 2026

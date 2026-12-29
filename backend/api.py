"""
SuperBrain Instagram Content Analysis API
Version: 1.02
FastAPI REST endpoints for analyzing Instagram content with MongoDB caching
With request queuing, live progress logging, and API key authentication
"""

from fastapi import FastAPI, HTTPException, Query, Header, Depends, Request, UploadFile, File, Body
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from pydantic import BaseModel, HttpUrl
from typing import Optional, List, Dict, Any
import subprocess
import asyncio
import base64
import sys
import os
import json
import zipfile
import io
from datetime import datetime
import logging
import re
import secrets
import string
import tempfile
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlsplit

# Import database module
from core.database import DB_PATH, Database, get_db
from core.thumbnails import make_thumbnail
from core.process_lock import ProcessLock, lock_dir
from core.token_file import read_token, write_token
from core.link_checker import open_link, validate_link
from core.url_guard import safe_get
from groups import analysis as group_analysis
from groups import records as group_records
from groups import routes as group_routes
from groups import sync as group_sync
from groups.config import Config as GroupConfig
from groups.store import GroupError, Store as GroupStore

# Configure logging
logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s - %(levelname)s - %(message)s',
    datefmt='%H:%M:%S'
)
logger = logging.getLogger(__name__)

def generate_api_token(length=8):
    """Generate an 8-character alphanumeric Access Token."""
    alphabet = string.ascii_uppercase + string.digits
    return ''.join(secrets.choice(alphabet) for _ in range(length))


def is_valid_api_token_format(token: str) -> bool:
    """Validate token format: exactly 8 alphanumeric chars."""
    return len(token) == 8 and token.isalnum()

# Persistent token path. Configurable via TOKEN_FILE so deployments (e.g.
# Coolify with TOKEN_FILE=/app/data/token.txt) can point it at a persistent
# volume; default preserves the previous behavior of backend/token.txt.
TOKEN_FILE = Path(os.getenv("TOKEN_FILE", str(Path(__file__).parent / "token.txt")))

def load_or_create_api_token():
    """Load existing API token or create one if missing."""
    # Processes starting together must agree on one token
    with ProcessLock(lock_dir(DB_PATH) / "token.lock"):
        if TOKEN_FILE.exists():
            content = TOKEN_FILE.read_text(encoding="utf-8", errors="ignore").strip()
            if content and is_valid_api_token_format(content):
                logger.info("=" * 80)
                logger.info(f"🔐 API Token: {content}")
                logger.info("=" * 80)
                return content

            if content:
                logger.warning("Existing token format is legacy/invalid. Regenerating 8-character Access Token.")

        token = generate_api_token()
        write_token(TOKEN_FILE, token)

    logger.info("=" * 80)
    logger.info(f"🔐 API Token (NEW): {token}")
    logger.info("=" * 80)
    return token

API_TOKEN = load_or_create_api_token()


def current_token() -> str:
    """The token as of now: another process may have reset it."""
    global API_TOKEN
    API_TOKEN = read_token(TOKEN_FILE) or API_TOKEN
    return API_TOKEN

async def verify_token(request: Request, x_api_key: str = Header(None, description="Access Token for authentication")):
    """
    Verify authentication using Access Token.
    Can be passed in X-API-Key header or token query parameter.
    """
    actual_token = x_api_key or request.query_params.get("token")
    if not secrets.compare_digest((actual_token or "").encode(), current_token().encode()):
        logger.warning("Invalid Access Token attempt from IP: %s", request.client.host if hasattr(request, 'client') and request.client else 'unknown')
        raise HTTPException(
            status_code=401,
            detail="Invalid Access Token. Use the token from backend/token.txt."
        )
    return actual_token

# Initialize FastAPI app
app = FastAPI(
    title="SuperBrain",
    description="AI-powered Instagram content analysis with caching",
    version="1.02"
)

# CORS configuration
import os

# Get allowed origins from environment variable or allow all for development
allowed_origins_env = os.getenv('ALLOWED_ORIGINS', '')
if allowed_origins_env:
    allowed_origins = [origin.strip() for origin in allowed_origins_env.split(',')]
else:
    # Development: allow all origins so phones on same WiFi can connect
    allowed_origins = ["*"]

app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_origins,
    allow_credentials=False if allowed_origins == ["*"] else True,
    allow_methods=["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allow_headers=["Content-Type", "Authorization", "X-API-Key"],
    expose_headers=["X-SuperBrain-Shortcode", "X-SuperBrain-Save-State", "X-SuperBrain-Already-Saved"],
)

# Security headers middleware
@app.middleware("http")
async def add_security_headers(request: Request, call_next):
    response = await call_next(request)
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["X-XSS-Protection"] = "1; mode=block"
    response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
    if request.url.path in ("/docs", "/redoc"):  # FastAPI's pages load their code from there
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; "
            "style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://fonts.googleapis.com; "
            "font-src https://fonts.gstatic.com; img-src 'self' data: https://fastapi.tiangolo.com "
            "https://cdn.redoc.ly; worker-src blob:")
    # CSP - adjust based on your needs
    # The invite page brings a stricter one
    response.headers.setdefault("Content-Security-Policy", "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'")
    return response

# Request queue management (persistent)
max_concurrent = 1  # Process one post at a time - queue others sequentially

# Track active analysis subprocesses so they can be killed on delete
_active_processes: dict = {}        # shortcode -> subprocess.Popen
_active_processes_lock = threading.Lock()

_STATIC_DIR = Path(__file__).parent / "static"
_THUMBNAILS_DIR = _STATIC_DIR / "thumbnails"
_THUMBNAILS_DIR.mkdir(parents=True, exist_ok=True)

from fastapi.staticfiles import StaticFiles
app.mount("/static", StaticFiles(directory=str(_STATIC_DIR)), name="static")

@app.get("/favicon.ico", include_in_schema=False)
async def favicon():
    ico = _STATIC_DIR / "favicon.ico"
    if ico.exists():
        return FileResponse(str(ico), media_type="image/x-icon")
    from fastapi.responses import Response
    return Response(status_code=204)

# Shared Instaloader instance for caption fetching (reuse session to avoid rate limits)
caption_loader = None
caption_loader_lock = threading.Lock()

def get_caption_loader():
    """Get or create shared Instaloader instance for caption fetching"""
    global caption_loader
    with caption_loader_lock:
        if caption_loader is None:
            import instaloader
            caption_loader = instaloader.Instaloader(
                download_pictures=False,
                download_videos=False,
                download_video_thumbnails=False,
                download_geotags=False,
                download_comments=False,
                save_metadata=False,
                compress_json=False,
                max_connection_attempts=1  # Fail fast
            )
        return caption_loader

# Initialize database and recover interrupted items on startup
db = get_db()
if db.is_connected():
    recovered = db.recover_interrupted_items()
    if recovered > 0:
        logger.info(f"🔄 Recovered {recovered} interrupted items from previous session")

ANALYSIS_LIMIT = 20 * 60  # seconds. Slow downloads and deep thinking take a while
MAX_ATTEMPTS = 3  # total tries for a queued item before it is dropped

_leader_lock = ProcessLock(lock_dir(db.db_path) / "leader.lock")


def is_leader() -> bool:
    """
    True in exactly one server process, which does the work that must not be
    doubled. Another one takes over when it dies.
    """
    return _leader_lock.acquire()


def _analysis_env(claim: str, force, anonymous=False) -> dict:
    env = {**os.environ, 'PYTHONIOENCODING': 'utf-8',
           'SUPERBRAIN_CLAIM': claim, 'SUPERBRAIN_FORCE': '1' if force else '',
           'SUPERBRAIN_ANONYMOUS': '1' if anonymous else ''}
    if anonymous:  # a link only others shared: none of the owner's logins
        env.pop('INSTAGRAM_USERNAME', None)
        env.pop('INSTAGRAM_PASSWORD', None)
    return env


@contextmanager
def _stopped_if_cancelled(db, shortcode: str, claim: str, process):
    """Stop the analysis if any process deletes the post or its queue row."""
    done = threading.Event()

    def watch():
        while not done.wait(1):
            if not db.holds_claim(shortcode, claim):
                logger.info(f"🛑 [{shortcode}] Stopping cancelled analysis")
                process.terminate()
                if not done.wait(5):
                    process.kill()
                return

    threading.Thread(target=watch, daemon=True).start()
    try:
        yield
    finally:
        done.set()
        # Held open while the analysis runs, see core/parent_watch.py
        if getattr(process, 'stdin', None):
            process.stdin.close()


def _unregister(shortcode: str, process) -> bool:
    """False if delete_post already took this process out."""
    with _active_processes_lock:
        if _active_processes.get(shortcode) is not process:
            return False
        del _active_processes[shortcode]
        return True


def _fail_group_only(db, shortcode: str, claim: str) -> bool:
    """A group-only analysis is not retried here: its jobs carry the failure."""
    item = db.get_queue_item(shortcode)
    if not item or not item['group_only'] or item['claim'] != claim:
        return False
    if item['status'] == 'retry':  # main.py set the time, e.g. for a quota
        seconds, reason = group_analysis.retry_seconds(item), group_analysis.wait_reason(item)
    else:
        seconds, reason = group_analysis.FAILURE_RETRY, "The analysis failed"
    return db.fail_group_row(shortcode, reason, seconds, claim, transient="limit" in reason)


def _release_failed(db, shortcode: str, claim: str):
    """Give up an analysis that failed, noting it for groups that wait for the link."""
    # A result we already have can still be sent: only a redo failed then
    if db.holds_claim(shortcode, claim) and not db.ai_content(shortcode):
        # Before the row goes, or the link would be queued again
        db.fail_group_jobs(shortcode, "The analysis failed", group_analysis.FAILURE_RETRY)
    db.remove_from_queue(shortcode, claim)


def _reschedule_or_drop(db, shortcode: str, url: str, claim: str):
    """A queued item failed: retry it in an hour, up to MAX_ATTEMPTS tries."""
    if _fail_group_only(db, shortcode, claim):
        return
    item = db.get_queue_item(shortcode)
    if not item or item['status'] != 'processing' or item['claim'] != claim:
        return  # deleted, or already rescheduled
    if (item['attempts'] or 0) + 1 < MAX_ATTEMPTS:
        content_type = item['content_type'] or validate_link(url)['content_type']
        db.queue_for_retry(shortcode, url, content_type, 'analysis_failed', retry_hours=1, claim=claim)
    else:
        logger.error(f"❌ [{shortcode}] Giving up after {MAX_ATTEMPTS} attempts")
        _release_failed(db, shortcode, claim)


def _what_went_wrong(output: str) -> str:
    """The lines of main.py's output that say why an analysis failed."""
    lines = [line.strip()[:300] for line in output.splitlines() if line.strip()]
    marked = [line for line in lines if any(mark in line for mark in "⚠✗❌⏰")]
    return "\n".join((marked or lines)[-12:])


def process_next_queue_item(db):
    """Claim the first queued item, if there is a free slot, and analyze it."""
    item = db.next_queued()  # personal saves first
    if not item:
        return
    shortcode = item['shortcode']
    url = item['url']

    claim = db.mark_processing(shortcode, url, max_concurrent, queued_only=True)
    if not claim:
        return
    row = db.get_queue_item(shortcode) or {}
    force = row.get('force')
    anonymous = bool(row.get('group_only') and row.get('anonymous'))

    logger.info(f"📋 Queue alert: Processing next in queue")
    logger.info(f"📊 Queue status: {len(db.get_queue())} remaining after this | Starting: {shortcode}")
    logger.info(f"📤 [{shortcode}] Starting analysis from queue...")

    # Run analysis
    try:
        # Nothing reads a pipe while we wait, and a full pipe would hang the
        # child: spool its output to a file.
        with tempfile.TemporaryFile() as out:
            process = subprocess.Popen(
                [sys.executable, "main.py", url],
                cwd=Path(__file__).parent,
                stdin=subprocess.PIPE,
                stdout=out,
                stderr=subprocess.STDOUT,
                env=_analysis_env(claim, force, anonymous),
            )

            # Register so delete_post can kill it
            with _active_processes_lock:
                _active_processes[shortcode] = process

            # Wait for completion
            with _stopped_if_cancelled(db, shortcode, claim, process):
                try:
                    process.wait(timeout=ANALYSIS_LIMIT)
                except subprocess.TimeoutExpired:
                    logger.error(f"❌ [{shortcode}] Process timed out after {ANALYSIS_LIMIT // 60} minutes. Killing...")
                    process.kill()
                    process.wait()

            # delete_post takes the entry out before killing the process
            deleted = not _unregister(shortcode, process)

            out.seek(max(0, out.seek(0, os.SEEK_END) - 50_000))
            why = _what_went_wrong(out.read().decode('utf-8', errors='replace'))

        row = db.get_queue_item(shortcode)
        if deleted or row is None or row['claim'] != claim:
            logger.info(f"🛑 [{shortcode}] Analysis stopped (post was deleted)")
        elif process.returncode == 0 and db.check_cache(shortcode) and not row['force']:
            # (a redo that saved nothing still has 'force' set, and the old record)
            logger.info(f"✅ Queue item completed: {shortcode}")
            db.remove_from_queue(shortcode, claim)
        elif process.returncode == 2 and row['status'] == 'retry':
            # main.py queued this item for retry — keep the row, unless only a
            # group wants it: then another host may manage
            if not _fail_group_only(db, shortcode, claim):
                logger.info(f"⏰ [{shortcode}] Will be tried again ({row['reason']}):\n{why}")
        else:
            logger.error(f"❌ Queue item failed (rc={process.returncode}): {shortcode}\n{why}")
            _reschedule_or_drop(db, shortcode, url, claim)

    except Exception as e:
        with _active_processes_lock:
            _active_processes.pop(shortcode, None)
        logger.error(f"❌ Error processing queue item {shortcode}: {e}")
        _reschedule_or_drop(db, shortcode, url, claim)


# Background worker to process queue
def queue_worker():
    """Background thread that processes queued items automatically"""
    logger.info("🔧 Queue worker thread started")
    next_retry_check = time.monotonic() + 150
    leading = False
    worker_db = db  # bound once, so tests can swap `db` without racing this thread
    
    while True:
        try:
            if not is_leader():
                time.sleep(1)
                continue
            if not leading:
                leading = True
                logger.info(f"👑 Process {os.getpid()} runs the queue")

            # Processes can die at any time, not only between server restarts
            worker_db.recover_interrupted_items()

            # ── Periodic retry-queue drain (every ~2.5 min) ─────────────────
            if time.monotonic() >= next_retry_check:
                next_retry_check = time.monotonic() + 150
                ready = worker_db.get_retry_ready()
                if ready:
                    logger.info(f"🔄 Promoting {len(ready)} retry-ready item(s) back to queue")
                    for r_item in ready:
                        logger.info(
                            f"   ↩ {r_item['shortcode']} "
                            f"(reason={r_item['reason']}, attempts={r_item['attempts']})"
                        )
                        worker_db.add_to_queue(r_item['shortcode'], r_item['url'])

            process_next_queue_item(worker_db)
            
            # Short, so a link queued by any process is picked up quickly
            time.sleep(1)
            
        except Exception as e:
            logger.error(f"Queue worker error: {e}")
            time.sleep(10)

# Start worker thread
worker_thread = threading.Thread(target=queue_worker, daemon=True)
worker_thread.start()
logger.info("✅ Background queue worker initialized")

# Groups hosted by this server. Every process answers requests; only the leader
# copies between hosts and asks for summaries.
_group_store = GroupStore(os.getenv("GROUPS_DB_PATH") or Path(db.db_path).parent / "groups.db")
app.state.groups = group_sync.Hosting(_group_store, GroupConfig(_group_store), Database)
group_service = group_sync.HostService(
    app.state.groups, group_analysis.Analyser(app.state.groups, _STATIC_DIR), is_leader).start()
app.add_middleware(group_routes.Signatures, hosting=lambda: app.state.groups)
app.add_exception_handler(GroupError, lambda request, error: group_routes.error_response(error))
app.include_router(group_routes.router)
app.include_router(group_routes.owner_router(verify_token))

# Request/Response models
class AnalyzeRequest(BaseModel):
    url: str
    force: bool = False
    wait: bool = True  # False: queue the link and answer at once

    class Config:
        json_schema_extra = {
            "example": {
                "url": "https://www.instagram.com/p/DRWKk5JiL0h/",
                "force": False
            }
        }

class AnalysisResponse(BaseModel):
    success: bool
    cached: bool
    data: Optional[dict] = None
    error: Optional[str] = None
    processing_time: Optional[float] = None


# API Endpoints

@app.get("/")
async def root():
    """API information and health check (no authentication required)"""
    
    backend_id = "unknown"
    backend_id_path = get_config_path("backend_id.txt")
    if backend_id_path.exists():
        backend_id = backend_id_path.read_text().strip()
    
    return {
        "backendId": backend_id,

        "name": "SuperBrain Instagram Analyzer API",
        "version": "1.02",
        "status": "operational",
        "authentication": "Required - Use Access Token with X-API-Key header",
        "message": "Run start.py on the server and use the token from token.txt.",
        "endpoints": {
            "POST /analyze": "Analyze content (requires auth)",
            "GET /caption": "Get post caption quickly (requires auth)",
            "GET /cache/{shortcode}": "Check cache (requires auth)",
            "GET /recent": "Get recent analyses (requires auth)",
            "GET /stats": "Database statistics (requires auth)",
            "GET /category/{category}": "Get by category (requires auth)",
            "GET /search": "Search by tags (requires auth)"
        }
    }


@app.get("/caption")
async def get_caption(url: str, token: str = Depends(verify_token)):
    """
    Quick caption fetch - calls caption.py as subprocess
    Simple and works every time
    """
    try:
        logger.info(f"🔍 Quick caption fetch for: {url}")
        
        # Extract shortcode for logging
        validation = validate_link(url)
        shortcode = validation['shortcode']
        
        # Run caption.py as subprocess - simple and reliable
        import subprocess
        import sys
        
        loop = asyncio.get_event_loop()
        
        def run_caption_script():
            # Use the same Python interpreter as the API (with all packages)
            python_exe = sys.executable
            print(f"[API] Using Python: {python_exe}")
            
            result = subprocess.run(
                [python_exe, 'analyzers/caption.py', url],
                capture_output=True,
                text=True,
                encoding='utf-8',
                errors='replace',
                timeout=15,
                cwd=str(Path(__file__).parent)
            )
            print(f"[API] Subprocess stdout: {repr(result.stdout[:200])}")
            print(f"[API] Subprocess stderr: {repr(result.stderr[:200])}")
            print(f"[API] Subprocess returncode: {result.returncode}")
            return result.stdout.strip() if result.stdout else ""
        
        try:
            caption_text = await asyncio.wait_for(
                loop.run_in_executor(None, run_caption_script),
                timeout=20.0
            )
        except asyncio.TimeoutError:
            logger.error(f"❌ [{shortcode}] Caption fetch timed out")
            return {
                "success": True,
                "shortcode": shortcode,
                "username": "",
                "title": "Instagram Post",
                "full_caption": ""
            }
        
        print(f"[API] Final caption_text: {repr(caption_text)}")
        
        # Check if it's an error message
        if caption_text.startswith('❌') or caption_text.startswith('ℹ️'):
            logger.warning(f"⚠️ [{shortcode}] {caption_text}")
            return {
                "success": True,
                "shortcode": shortcode,
                "username": "",
                "title": "Instagram Post",
                "full_caption": ""
            }
        
        # Limit to 100 chars for title
        title = caption_text[:100] if len(caption_text) > 100 else caption_text
        title = title if title else "Instagram Post"
        
        logger.info(f"✅ [{shortcode}] Caption: {title}")
        
        return {
            "success": True,
            "shortcode": shortcode,
            "username": "",
            "title": title,
            "full_caption": caption_text
        }
        
    except Exception as e:
        logger.error(f"❌ Caption fetch failed: {str(e)}", exc_info=True)
        return {
            "success": True,
            "shortcode": "",
            "username": "",
            "title": "Instagram Post",
            "full_caption": "",
            "error": str(e)
        }


# Strong references to analyses that must outlive a cancelled request
_analysis_tasks: set = set()

_SAVE_STATE_BY_STATUS = {409: "processing", 503: "queued", 202: "retry"}


def _save_headers(shortcode: str, state: str) -> dict:
    return {"X-SuperBrain-Shortcode": shortcode, "X-SuperBrain-Save-State": state}


def _analysis_task_done(task):
    _analysis_tasks.discard(task)
    if not task.cancelled():
        task.exception()  # retrieved here in case the request is gone


@app.post("/analyze", response_model=AnalysisResponse)
async def analyze_instagram(request: AnalyzeRequest, response: Response,
                            token: str = Depends(verify_token)):
    """
    Analyze content from URL (Instagram, YouTube, or web page)

    - Checks cache first for instant retrieval
    - If not cached, adds to processing queue
    - Handles multiple concurrent requests with queuing
    - Returns comprehensive summary with title, tags, music, category
    """
    start_time = datetime.now()

    # Detect content type and extract primary key
    try:
        url_str = str(request.url)
        validation = await asyncio.to_thread(open_link, get_db(), url_str)  # may open a short link
        if validation.get('retry'):
            # The phone sends it again on a 503, and gives up on a 400
            raise HTTPException(status_code=503, detail=validation['error'], headers={"Retry-After": "60"})
        if not validation['valid']:
            raise ValueError(validation['error'])
        shortcode    = validation['shortcode']
        content_type = validation['content_type']
        # Use the normalised URL (e.g. canonical YouTube URL)
        url_str = validation['url']
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"Invalid URL: {str(e)}")
    
    logger.info(f"📥 New request: {shortcode}")

    # Read before the save changes it: an undo must not remove an earlier save
    already = {"X-SuperBrain-Already-Saved": str(get_db().is_saved(shortcode)).lower()}

    # Shielded so a cancelled request can't abandon a claimed slot half-way
    task = asyncio.create_task(
        _analyze_link(request, shortcode, content_type, url_str, start_time)
    )
    _analysis_tasks.add(task)
    task.add_done_callback(_analysis_task_done)
    try:
        result = await asyncio.shield(task)
    except HTTPException as he:
        he.headers = _save_headers(shortcode, _SAVE_STATE_BY_STATUS.get(he.status_code, "failed")) | already
        raise
    if isinstance(result, JSONResponse):  # queued without waiting; carries its own headers
        result.headers.update(already)
        return result
    response.headers.update(_save_headers(shortcode, "complete") | already)
    return result


async def _analyze_link(request: AnalyzeRequest, shortcode: str, content_type: str,
                        url_str: str, start_time: datetime) -> AnalysisResponse:
    # Initialize database connection
    db = get_db()
    claim = None  # only a row this request claimed may be released
    
    try:
        # Step 1: Check database cache first
        logger.info(f"🔍 [{shortcode}] Checking database cache...")
        # This is a personal save: a group row for the link, or a result made
        # for one, is now the owner's too
        db.save_to_library(shortcode, request.force)
        cached_result = db.check_cache(shortcode)
        
        # Restore soft-deleted post if user is re-adding it
        if cached_result and cached_result.get('is_hidden') == 1:
            db.restore_post(shortcode)
            cached_result['is_hidden'] = 0
            logger.info(f"♻️ [{shortcode}] Restored from soft-delete.")

        # Force re-analyze: the old record stays until the new one replaces it
        force_reanalyze = bool(cached_result) and request.force
        if force_reanalyze:
            logger.info(f"🔄 [{shortcode}] Force re-analyze requested")
            cached_result = None  # fall through to fresh analysis
        elif cached_result:
            logger.info(f"⚡ [{shortcode}] Found in cache! Returning instantly.")

        if cached_result:
            # Filter response
            filtered_data = {
                'shortcode': shortcode,
                'url': cached_result.get('url', ''),
                'username': cached_result.get('username', ''),
                'content_type': cached_result.get('content_type', content_type),
                'thumbnail': cached_result.get('thumbnail', ''),
                'title': cached_result.get('title', ''),
                'summary': cached_result.get('summary', ''),
                'tags': cached_result.get('tags', []),
                'music': cached_result.get('music', ''),
                'category': cached_result.get('category', '')
            }
            
            processing_time = (datetime.now() - start_time).total_seconds()
            logger.info(f"✅ [{shortcode}] Response sent ({processing_time:.2f}s)")
            
            return AnalysisResponse(
                success=True,
                cached=True,
                data=filtered_data,
                processing_time=processing_time
            )
        
        # Step 2: Not in cache - check if already being processed
        logger.info(f"💾 [{shortcode}] Not in cache")
        
        if not request.wait:
            return _queue_without_waiting(db, shortcode, url_str, force_reanalyze)

        # Step 3: Claim the processing slot, or queue if it is taken
        claim = db.mark_processing(shortcode, url_str, max_concurrent, force=force_reanalyze)

        already_processing = HTTPException(
            status_code=409,
            detail="This URL is already being analyzed. Please wait and try again in a moment."
        )
        if not claim and shortcode in db.get_processing():
            logger.warning(f"⏳ [{shortcode}] Already being processed. Please wait...")
            raise already_processing

        if not claim:
            logger.warning(f"🚦 [{shortcode}] Server busy - 1 post analyzing. Adding to queue...")
            # An item that is already queued keeps its position
            queue_position = db.add_to_queue(shortcode, url_str, force_reanalyze)
            if queue_position > 0:
                logger.info(f"📝 [{shortcode}] ✅ Added to queue at position {queue_position}")
                logger.info(f"📊 Queue status: {len(db.get_queue())} waiting | 1 analyzing")
                raise HTTPException(
                    status_code=503,
                    detail=f"Server busy analyzing 1 post. Your request is queued (position: {queue_position}). It will be processed automatically. Check back in a few minutes."
                )
            if queue_position == 0:
                raise already_processing
            raise HTTPException(
                status_code=500,
                detail="Failed to add to queue. Please try again."
            )
        
        # Step 4: Start processing
        queue_items = db.get_queue()
        if len(queue_items) > 0:
            logger.info(f"📊 Queue status: {len(queue_items)} waiting | Starting: {shortcode}")
        logger.info(f"🚀 [{shortcode}] Starting analysis...")
        
        # Run main.py as subprocess — executed in a thread pool so the asyncio
        # event loop stays free to serve /ping and other requests during analysis.
        logger.info(f"📊 [{shortcode}] Phase 1: Downloading content...")

        def _run_subprocess() -> tuple:
            # stderr goes to a file: a full stderr pipe would hang the child
            # while we are still reading stdout
            err = tempfile.TemporaryFile(mode='w+', encoding='utf-8', errors='replace')
            proc = subprocess.Popen(
                [sys.executable, "main.py", url_str],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=err,
                text=True,
                encoding='utf-8',
                env=_analysis_env(claim, force_reanalyze),
                cwd=str(Path(__file__).parent),
                bufsize=1
            )
            with _active_processes_lock:
                _active_processes[shortcode] = proc
            lines = []
            with _stopped_if_cancelled(db, shortcode, claim, proc):
                for line in proc.stdout:
                    lines.append(line)
                    lc = line.strip()
                    if "Step 4: Running Parallel Analysis" in lc:
                        logger.info(f"⚡ [{shortcode}] Phase 2: Images, speech, music and text...")
                    elif "GENERATING COMPREHENSIVE SUMMARY" in lc:
                        logger.info(f"🧠 [{shortcode}] Phase 3: Generating AI summary...")
                    elif "Saving to Database" in lc:
                        logger.info(f"💾 [{shortcode}] Phase 4: Saving to database...")
                proc.wait()
            _unregister(shortcode, proc)
            with err:
                err.seek(0)
                return proc.returncode, ''.join(lines), err.read()

        try:
            returncode, stdout, stderr = await asyncio.wait_for(
                asyncio.to_thread(_run_subprocess),
                timeout=ANALYSIS_LIMIT
            )
        except asyncio.TimeoutError:
            logger.error(f"❌ [{shortcode}] Analysis reached {ANALYSIS_LIMIT // 60}-minute timeout. Forcing termination.")
            with _active_processes_lock:
                proc = _active_processes.pop(shortcode, None)
            if proc:
                try:
                    proc.kill()
                    proc.wait()
                except Exception:
                    pass
            _release_failed(db, shortcode, claim)
            raise HTTPException(
                status_code=504,
                detail=f"Analysis timed out. It took longer than {ANALYSIS_LIMIT // 60} minutes."
            )
        
        if stderr.strip():
            # Log stderr from main.py to help diagnose issues
            logger.warning(f"⚠️  [{shortcode}] main.py stderr:\n{stderr[:1000]}")
        
        if not db.holds_claim(shortcode, claim):
            raise HTTPException(
                status_code=400,
                detail="Analysis stopped: the post was deleted while it was being analyzed."
            )

        if returncode == 2:
            # main.py detected quota exhaustion (Instagram block or AI) and queued item for retry.
            # NOTE: Do NOT remove from queue here — main.py already called
            # queue_for_retry() which set status='retry'. Removing would lose it.
            row = db.get_queue_item(shortcode)
            if row and row['status'] == 'processing':
                # main.py could not write the retry; don't leave the slot taken
                db.queue_for_retry(shortcode, url_str, content_type, 'quota', retry_hours=24, claim=claim)
            logger.info(f"⏰ [{shortcode}] Rate limit or quota exhausted (often Instagram blocking the download). Your request has been queued for automatic retry in 24 hours.")
            raise HTTPException(
                status_code=202,
                detail="Rate limit or quota exhausted (often Instagram blocking the download). Your request has been queued for automatic retry in 24 hours."
            )
        
        if returncode != 0:
            # Extract last meaningful error line from stdout for the error message
            error_lines = [l.strip() for l in stdout.splitlines() if l.strip() and ('❌' in l or 'Error' in l or 'failed' in l.lower())]
            error_detail = error_lines[-1] if error_lines else (stderr.strip()[:200] or "Analysis failed")
            logger.error(f"❌ [{shortcode}] Analysis failed: {error_detail}")
            logger.debug(f"[{shortcode}] stdout tail:\n{stdout[-800:]}")
            raise HTTPException(
                status_code=400,
                detail=error_detail
            )
        
        logger.info(f"✅ [{shortcode}] Analysis complete! Fetching from database...")
        
        # Get result from database — retry up to 4 times in case the SQLite write
        # hasn't flushed yet (race condition between subprocess write and our read).
        analysis = None
        for _attempt in range(4):
            # A redo that hasn't saved yet must not pass the old record off as new
            redo_pending = (db.get_queue_item(shortcode) or {}).get('force')
            analysis = None if redo_pending else db.check_cache(shortcode)
            if analysis:
                if _attempt > 0:
                    logger.info(f"🔄 [{shortcode}] Found in database on retry {_attempt}")
                break
            if _attempt < 3:
                logger.warning(f"⏳ [{shortcode}] Not in DB yet (attempt {_attempt+1}/4), retrying in 1s…")
                await asyncio.sleep(1)
        
        if not analysis:
            logger.error(f"❌ [{shortcode}] Not found in database after 4 attempts!")
            raise HTTPException(
                status_code=500,
                detail="Analysis completed but result not found in database"
            )
        
        # Filter response
        filtered_data = {
            'shortcode': shortcode,
            'url': analysis.get('url', ''),
            'username': analysis.get('username', ''),
            'content_type': analysis.get('content_type', content_type),
            'thumbnail': analysis.get('thumbnail', ''),
            'title': analysis.get('title', ''),
            'summary': analysis.get('summary', ''),
            'tags': analysis.get('tags', []),
            'music': analysis.get('music', ''),
            'category': analysis.get('category', '')
        }
        
        processing_time = (datetime.now() - start_time).total_seconds()
        logger.info(f"✅ [{shortcode}] Response sent ({processing_time:.2f}s total)")
        
        # Remove from processing queue
        db.remove_from_queue(shortcode, claim)
        logger.info(f"🔓 [{shortcode}] Released from processing queue")
        
        return AnalysisResponse(
            success=True,
            cached=False,
            data=filtered_data,
            processing_time=processing_time
        )
        
    except HTTPException as he:
        # Don't remove from queue for 202 (retry-queued) — the item was
        # intentionally kept in the retry queue by main.py.
        if claim and he.status_code != 202:
            _release_failed(db, shortcode, claim)
        raise
    except subprocess.SubprocessError as e:
        logger.error(f"❌ [{shortcode}] Subprocess error: {str(e)}")
        if claim:
            _release_failed(db, shortcode, claim)
        raise HTTPException(status_code=500, detail=f"Processing error: {str(e)}")
    except Exception as e:
        logger.error(f"❌ [{shortcode}] Unexpected error: {str(e)}")
        if claim:
            _release_failed(db, shortcode, claim)
        raise HTTPException(status_code=500, detail=f"Server error: {str(e)}")


def _queue_without_waiting(db, shortcode: str, url: str, force: bool) -> JSONResponse:
    row = db.get_queue_item(shortcode)
    if row and row['group_only']:  # a group wanted it just now
        db.claim_for_owner(shortcode, force)
    state = row['status'] if row else None
    if state is None:
        position = db.add_to_queue(shortcode, url, force)
        if position < 0:
            raise HTTPException(status_code=500, detail="Failed to add to queue. Please try again.")
        state = "queued" if position else "processing"
    elif force:
        db.require_reanalysis(shortcode)
    logger.info(f"📝 [{shortcode}] {state} (not waiting)")
    return JSONResponse(
        status_code=202,
        content={"success": True, "cached": False, "status": state, "shortcode": shortcode},
        headers=_save_headers(shortcode, state),
    )


@app.get("/cache/{shortcode}")
async def check_cache(shortcode: str, token: str = Depends(verify_token)):
    """
    Check if Instagram post is already analyzed and cached
    
    - Returns cached analysis if available
    - Returns 404 if not found
    - Requires API authentication
    """
    try:
        db = get_db()
        result = db.check_cache(shortcode)
        
        if not result or not result['in_library']:
            raise HTTPException(status_code=404, detail="Not found in cache")
        
        # Filter response to only include essential fields
        filtered_data = {
            'url': result.get('url', ''),
            'username': result.get('username', ''),
            'title': result.get('title', ''),
            'summary': result.get('summary', ''),
            'tags': result.get('tags', []),
            'music': result.get('music', ''),
            'category': result.get('category', '')
        }
        
        return {
            "success": True,
            "cached": True,
            "data": filtered_data
        }
        
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/recent")
async def get_recent_analyses(
    limit: int = Query(default=50, ge=1, le=1000),
    offset: int = Query(default=0, ge=0),
    token: str = Depends(verify_token),
):
    """
    Get recent analyses from database (lightweight — no analysis blobs)

    - Returns most recently analyzed content with UI-essential fields only
    - Supports pagination via offset
    - Default limit: 50, max: 1000
    - Requires API authentication
    """
    try:
        db = get_db()
        results = db.get_recent_light(limit=limit, offset=offset)
        total = db.get_total_count()

        return {
            "success": True,
            "count": len(results),
            "total": total,
            "offset": offset,
            "data": results
        }

    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/sync")
async def sync_posts(
    since: str = Query(..., description="ISO timestamp — return posts updated after this time"),
    limit: int = Query(default=500, ge=1, le=1000),
    offset: int = Query(default=0, ge=0, description="Number of matching rows to skip"),
    token: str = Depends(verify_token),
):
    """
    Delta sync endpoint — returns posts modified after the given timestamp.
    Used by the mobile app to incrementally update its local SQLite database.
    Only returns lightweight fields (no analysis blobs).
    """
    try:
        db = get_db()
        page = db.get_posts_since(since, limit=limit + 1, offset=offset)
        has_more = len(page) > limit
        results = page[:limit]

        return {
            "success": True,
            "count": len(results),
            "since": since,
            "offset": offset,
            "next_offset": offset + len(results) if has_more else None,
            "has_more": has_more,
            "data": results
        }

    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/sync/deleted")
async def sync_deleted(
    since: str = Query(..., description="ISO timestamp — return posts deleted after this time"),
    token: str = Depends(verify_token),
):
    """
    Returns shortcodes of posts that were soft-deleted after the given timestamp.
    The mobile app uses this to remove posts from its local database.
    """
    try:
        db = get_db()
        results = db.get_deleted_since(since)

        return {
            "success": True,
            "count": len(results),
            "since": since,
            "data": results
        }

    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/stats")
async def get_database_stats(token: str = Depends(verify_token)):
    """
    Get database statistics
    
    - Total documents
    - Storage usage
    - Category breakdown
    - Capacity information
    - Requires API authentication
    """
    try:
        db = get_db()
        stats = db.get_stats()
        
        return {
            "success": True,
            "data": stats
        }
        
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/categories")
async def get_all_categories(token: str = Depends(verify_token)):
    """
    Get all categories with post counts
    - Requires API authentication
    """
    try:
        db = get_db()
        stats = db.get_stats()
        category_counts = stats.get('categories', {})
        
        # Convert to list format with icons
        categories = []
        for cat, count in sorted(category_counts.items(), key=lambda x: -x[1]):
            categories.append({
                'id': cat.lower(),
                'name': cat,
                'count': count
            })
        
        return {
            "success": True,
            "categories": categories,
            "total": sum(c['count'] for c in categories)
        }
        
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/category/{category}")
async def get_by_category(
    category: str,
    limit: int = Query(default=20, ge=1, le=100),
    token: str = Depends(verify_token)
):
    """
    Get analyses by category
    
    Categories: product, places, food, fashion, fitness, education, 
                entertainment, pets, other
    - Requires API authentication
    """
    try:
        db = get_db()
        results = db.get_by_category(category, limit=limit)
        
        return {
            "success": True,
            "category": category,
            "count": len(results),
            "data": results
        }
        
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/search")
async def search_by_tags(
    tags: str = Query(..., description="Comma-separated tags to search"),
    limit: int = Query(default=20, ge=1, le=100),
    token: str = Depends(verify_token)
):
    """
    Search analyses by tags
    
    - Provide comma-separated tags
    - Example: travel,sikkim,budget
    - Requires API authentication
    """
    try:
        tag_list = [tag.strip() for tag in tags.split(',')]
        
        db = get_db()
        results = db.search_tags(tag_list, limit=limit)
        
        return {
            "success": True,
            "tags": tag_list,
            "count": len(results),
            "data": results
        }
        
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/ping")
async def ping():
    """Ultra-lightweight liveness check — no DB, no auth, instant response."""
    return {"status": "ok", "timestamp": datetime.now().isoformat()}


@app.get("/status")
async def status():
    """
    Server status check - no auth required.
    """
    return {
        "status": "online",
        "version": "2.1.0",
        "message": "Server is running. Configure app with server URL and Access Token from token.txt."
    }


@app.get("/router-status")
async def router_status(token: str = Depends(verify_token)):
    """
    Exposes the live ModelRouter ranking: per-model availability, measured
    latency (EMA), cooldown state, success/fail counts, and the resolved
    fallback order for text and vision tasks.

    The router already tracks all this in memory; it was only surfaced via the
    console (print_rankings). This endpoint makes it queryable for dashboards,
    health checks, and self-healing automations. The router instance is a
    process-wide singleton, so reading it is side-effect free.
    """
    from core.model_router import get_router, MODELS_BY_KEY

    router = get_router()

    def _model_entry(key: str) -> dict:
        m = MODELS_BY_KEY.get(key) or getattr(router, "_dynamic_models", {}).get(key) or {}
        s = router._state.get(key, router._default_model_state_dynamic(key))
        down_until = s.get("down_until")
        return {
            "key": key,
            "provider": m.get("provider"),
            "model_id": m.get("model_id"),
            "type": m.get("type"),
            "available": router._is_available(key),
            "base_priority": m.get("base_priority"),
            "effective_priority": round(router._effective_priority(key), 3),
            "avg_response_s": s.get("avg_response_s"),
            "success_count": s.get("success_count", 0),
            "fail_count": s.get("fail_count", 0),
            "down_until": down_until,
            "last_error": s.get("last_error"),
        }

    ranked_text = router._ranked_models("text")
    ranked_vision = router._ranked_models("vision")

    return {
        "providers": router.get_available_providers(),
        "text": {
            "fallback_order": [_model_entry(k) for k in ranked_text],
            "preferred": ranked_text[0] if ranked_text else None,
        },
        "vision": {
            "fallback_order": [_model_entry(k) for k in ranked_vision],
            "preferred": ranked_vision[0] if ranked_vision else None,
        },
        "dynamic_models_discovered": len(getattr(router, "_dynamic_models", {})),
    }


@app.get("/connect-info")
async def connect_info(request: Request):
    """
    Returns connection details for QR code scanning.
    No auth required — used by the mobile app to auto-fill settings.
    The URL is built from the request so it matches whatever address the client used.

    SECURITY: this endpoint is unauthenticated, so it never returns the
    Access Token. The QR code carries its own token.
    """
    # Build the base URL from the incoming request
    scheme = request.headers.get('x-forwarded-proto', request.url.scheme)
    host = request.headers.get('x-forwarded-host', request.headers.get('host', 'localhost:5000'))
    base_url = f"{scheme}://{host}"

    info = {
        "url": base_url,
        "version": "2.1.0",
        "name": "SuperBrain"
    }

    return info


@app.get("/analysis-status/{shortcode}")
async def analysis_status(shortcode: str, token: str = Depends(verify_token)):
    """
    Check if a post has been analyzed yet.
    Returns status: 'complete', 'processing', 'queued', 'retry', or 'not_found'.
    Used by the app to poll for completion after sharing a URL.
    """
    try:
        db = get_db()

        # Read the row before the cache: a result is saved before its row is
        # removed, so a link that finishes in between is still seen as complete
        row = db.get_queue_item(shortcode)
        if row and row['group_only']:
            row = None  # a group's link, not one of the owner's saves

        # Check if fully analyzed
        cached = db.check_cache(shortcode)
        if cached and not cached['in_library']:
            cached = None
        # While a redo is waiting or running, report that, not the old result
        if cached and not (row and row['force']):
            return {
                "status": "complete",
                "shortcode": shortcode,
                "title": cached.get('title', ''),
                "category": cached.get('category', ''),
                "data": {
                    'title': cached.get('title', ''),
                    'summary': cached.get('summary', ''),
                    'tags': cached.get('tags', []),
                    'category': cached.get('category', ''),
                    'content_type': cached.get('content_type', ''),
                    'thumbnail': cached.get('thumbnail', ''),
                }
            }

        if row and row['status'] == 'queued':
            return {"status": "queued", "shortcode": shortcode, "position": row['position']}
        if row and row['status'] == 'retry':
            return {"status": "retry", "shortcode": shortcode, "retry_after": row['retry_after']}
        if row:
            return {"status": "processing", "shortcode": shortcode}

        # Older servers also said not_found for analyses that were still running,
        # so tell the app that this one can be believed.
        return {"status": "not_found", "shortcode": shortcode, "authoritative": True}

    except Exception as e:
        logger.error(f"Error checking analysis status for {shortcode}: {e}")
        raise HTTPException(status_code=500, detail=str(e))


class ConnectRequest(BaseModel):
    """Request model for deprecated /connect endpoint."""
    api_key: Optional[str] = None


@app.post("/connect")
async def connect(request: ConnectRequest):
    """
    Deprecated endpoint kept for backward compatibility.
    Use direct Server URL + API key configuration in app settings.
    """
    raise HTTPException(
        status_code=410,
        detail="Deprecated. Configure Server URL and Access Token directly in app Settings."
    )


# ─────────────────────────────────────────────────────────────────
# Collections endpoints
# ──────────────────────────────────────────────────────────────────

class CollectionUpsertRequest(BaseModel):
    id: str
    name: str
    icon: str = "📁"
    post_ids: List[str] = []
    created_at: Optional[str] = None
    updated_at: Optional[str] = None


class CollectionPostsRequest(BaseModel):
    post_ids: List[str]


# Allowed fields for import validation
ALLOWED_POST_FIELDS = {
    'shortcode', 'url', 'username', 'content_type', 'post_date',
    'likes', 'thumbnail', 'title', 'summary', 'tags', 'music', 'category',
    'visual_analysis', 'audio_transcription', 'text_analysis'
}

class ImportData(BaseModel):
    version: Optional[str] = None
    posts: List[dict] = []
    collections: List[dict] = []


@app.get("/collections")
async def get_collections(token: str = Depends(verify_token)):
    """Return all collections stored on the server."""
    try:
        db = get_db()
        return {"success": True, "data": db.get_collections()}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/collections")
async def upsert_collection(req: CollectionUpsertRequest, token: str = Depends(verify_token)):
    """Create or fully replace a collection (upsert by id)."""
    try:
        db = get_db()
        saved = db.upsert_collection(
            req.id, req.name, req.icon, req.post_ids,
            req.created_at, req.updated_at
        )
        if saved:
            return {"success": True, "data": saved}
        raise HTTPException(status_code=500, detail="Failed to save collection")
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.put("/collections/{collection_id}/posts")
async def update_collection_posts(collection_id: str, req: CollectionPostsRequest,
                                   token: str = Depends(verify_token)):
    """Replace the post_ids list for a collection."""
    try:
        db = get_db()
        ok = db.update_collection_posts(collection_id, req.post_ids)
        if ok:
            return {"success": True, "data": db.get_collection(collection_id)}
        raise HTTPException(status_code=404, detail="Collection not found")
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.delete("/collections/{collection_id}")
async def delete_collection(collection_id: str, token: str = Depends(verify_token)):
    """Delete a collection by id. The default Watch Later cannot be deleted."""
    if collection_id == "default_watch_later":
        raise HTTPException(status_code=403, detail="Cannot delete the default Watch Later collection")
    try:
        db = get_db()
        ok = db.delete_collection(collection_id)
        if ok:
            return {"success": True, "message": "Collection deleted"}
        raise HTTPException(status_code=404, detail="Collection not found")
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/health")
async def health_check(token: str = Depends(verify_token)):
    """API health check with database connectivity test (requires auth)"""
    try:
        db = get_db()
        stats = db.get_stats()
        
        return {
            "status": "healthy",
            "database": "connected",
            "documents": stats.get('document_count', 0),
            "timestamp": datetime.now().isoformat()
        }
        
    except Exception as e:
        return {
            "status": "unhealthy",
            "database": "disconnected",
            "error": str(e),
            "timestamp": datetime.now().isoformat()
        }


@app.get("/queue-status")
async def queue_status(token: str = Depends(verify_token)):
    """Get current queue and processing status"""
    try:
        db = get_db()
        processing = db.get_processing()
        queue = db.get_queue()
        
        retry_queue = db.get_retry_queue()
        return {
            "currently_processing": processing,
            "processing_count": len(processing),
            "queue": queue,
            "queue_count": len(queue),
            "retry_queue": retry_queue,
            "retry_count": len(retry_queue),
            "max_concurrent": max_concurrent,
            # A group's link takes a slot too, but is not listed
            "available_slots": max(0, max_concurrent - len(db.get_processing(include_group=True)))
        }
    except Exception as e:
        logger.error(f"Error getting queue status: {e}")
        return {
            "error": str(e),
            "timestamp": datetime.now().isoformat()
        }


@app.delete("/post/{shortcode}")
async def delete_post(shortcode: str, token: str = Depends(verify_token)):
    """Delete a post by shortcode, killing any active analysis subprocess"""
    try:
        db = get_db()

        # A group's row for the link goes on: the group's copy is not the owner's
        group_only = (db.get_queue_item(shortcode) or {}).get('group_only')

        # Kill active analysis subprocess if this post is currently being processed
        with _active_processes_lock:
            proc = None if group_only else _active_processes.pop(shortcode, None)
        if proc and proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
            logger.info(f"🛑 Killed active analysis for: {shortcode}")

        # Remove from queue (handles both 'queued' and 'processing' states)
        if not group_only:
            db.remove_from_queue(shortcode)

        result = db.delete_post(shortcode)

        if result:
            logger.info(f"✅ Deleted post: {shortcode}")
            return {
                "success": True,
                "message": "Post deleted successfully",
                "shortcode": shortcode
            }
        else:
            raise HTTPException(status_code=404, detail="Post not found")

    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Error deleting post: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@app.put("/post/{shortcode}")
async def update_post(shortcode: str, updates: dict, token: str = Depends(verify_token)):
    """Update a post's category, title, or summary"""
    try:
        db = get_db()
        
        # Only allow specific fields to be updated
        allowed_fields = {'category', 'title', 'summary'}
        filtered_updates = {k: v for k, v in updates.items() if k in allowed_fields}
        
        if not filtered_updates:
            raise HTTPException(status_code=400, detail="No valid fields to update")
        
        result = db.update_post(shortcode, filtered_updates)
        
        if result:
            logger.info(f"✅ Updated post: {shortcode} - {list(filtered_updates.keys())}")
            return {
                "success": True,
                "message": "Post updated successfully",
                "shortcode": shortcode,
                "updated_fields": list(filtered_updates.keys())
            }
        else:
            raise HTTPException(status_code=404, detail="Post not found")
            
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Error updating post: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/queue/retry")
async def get_retry_queue(token: str = Depends(verify_token)):
    """Show all items currently scheduled for automatic retry"""
    try:
        items = db.get_retry_queue()
        return {
            "retry_queue": items,
            "count": len(items)
        }
    except Exception as e:
        logger.error(f"Error fetching retry queue: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/queue/retry/flush")
async def flush_retry_queue(token: str = Depends(verify_token)):
    """Immediately promote all retry-ready items to the active queue"""
    try:
        db = get_db()
        ready = db.get_retry_ready()
        for item in ready:
            db.add_to_queue(item['shortcode'], item['url'])
            logger.info(f"🔄 Flushed retry item: {item['shortcode']} ({item['reason']})")
        return {
            "flushed": len(ready),
            "items": [i['shortcode'] for i in ready]
        }
    except Exception as e:
        logger.error(f"Error flushing retry queue: {e}")
        raise HTTPException(status_code=500, detail=str(e))

@app.delete("/queue/{shortcode}")
async def delete_queue_item(shortcode: str, token: str = Depends(verify_token)):
    """Remove an item from the processing or retry queue"""
    try:
        db = get_db()
        if not (db.get_queue_item(shortcode) or {}).get('group_only'):
            db.remove_from_queue(shortcode)
        return {"success": True, "message": f"Removed {shortcode} from queue"}
    except Exception as e:
        logger.error(f"Error removing {shortcode} from queue: {e}")
        raise HTTPException(status_code=500, detail=str(e))


# ─────────────────────────────────────────────────────────────────
# Reset endpoints (admin only)
# ─────────────────────────────────────────────────────────────────

@app.post("/reset/api-token")
async def reset_api_token(token: str = Depends(verify_token)):
    """
    Reset the API token. A new token will be generated.
    - Requires API authentication
    - Returns the new token
    """
    global API_TOKEN
    try:
        # Generate new 8-character alphanumeric token
        new_token = generate_api_token()
        
        # Save to file
        write_token(TOKEN_FILE, new_token)
        
        # Update in-memory token so it takes effect immediately
        API_TOKEN = new_token
        
        logger.warning("API token was reset by a client")
        
        return {
            "success": True,
            "new_token": new_token,
            "message": "API token has been reset. Update this token in your mobile app settings."
        }
    except Exception as e:
        logger.error(f"Error resetting API token: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/reset/database")
async def reset_database(
    token: str = Depends(verify_token),
    confirm: str = Body(..., description="Must be 'DELETE_ALL' to confirm")
):
    """
    Reset (clear) the database. This will delete all posts and collections.
    - Requires API authentication
    - Requires confirm='DELETE_ALL' in body
    """
    if confirm != "DELETE_ALL":
        raise HTTPException(status_code=400, detail="Confirmation required: pass confirm='DELETE_ALL'")
    
    try:
        db = get_db()

        # Delete all posts/collections/queue entries in SQLite
        conn = db._conn
        cur_posts = conn.execute("DELETE FROM analyses")
        conn.execute("DELETE FROM collections")
        conn.execute("DELETE FROM processing_queue")
        conn.execute("DELETE FROM group_jobs")

        # Recreate default Watch Later collection
        now = datetime.utcnow().isoformat()
        conn.execute(
            "INSERT INTO collections (id, name, icon, post_ids, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
            ('default_watch_later', 'Watch Later', 'time', '[]', now, now)
        )
        conn.commit()

        deleted_count = cur_posts.rowcount
        
        logger.warning(f"🗑️ Database was reset by a client. Deleted {deleted_count} posts.")
        
        return {
            "success": True,
            "deleted_count": deleted_count,
            "message": f"Database cleared. {deleted_count} posts deleted."
        }
    except Exception as e:
        logger.error(f"Error resetting database: {e}")
        raise HTTPException(status_code=500, detail=str(e))


# ─────────────────────────────────────────────────────────────────
# Import/Export endpoints
# ─────────────────────────────────────────────────────────────────

@app.get("/export")
async def export_data(
    background_tasks: __import__('fastapi').BackgroundTasks,
    token: str = Depends(verify_token),
    limit: int = Query(default=10000, ge=1, le=50000, description="Max posts to export"),
    offset: int = Query(default=0, ge=0, description="Offset for pagination"),
    format: str = Query(default="json", description="Export format: json or zip")
):
    """
    Export data as JSON or ZIP (posts, collections, settings).
    - Requires API authentication
    - Supports pagination with limit and offset
    """
    import tempfile
    import os
    
    try:
        db = get_db()
        
        # Get posts with pagination using SQLite
        posts = db.get_all_posts(limit=limit, offset=offset)
        # Convert sqlite3.Row objects to fully mutable dictionaries
        posts_list = [dict(p) for p in posts]
        
        collections = db.get_all_collections()
        stats = db.get_stats()
        
        export_payload = {
            "version": "1.0",
            "exported_at": datetime.now().isoformat(),
            "posts": posts_list,
            "collections": collections,
            "stats": stats
        }
        
        if format.lower() == "zip":
            # Create a zip file on disk to avoid memory explosion
            tmp = tempfile.NamedTemporaryFile(delete=False, suffix=".zip")
            zip_path = tmp.name
            tmp.close()
            
            async def download_image(sem, post_dict):
                url = post_dict.get('thumbnail_url') or post_dict.get('thumbnail')
                if not url:
                    return None
                    
                shortcode = post_dict.get('shortcode')
                if not shortcode: return None

                if url.startswith("/static/"):
                    local_path = url.replace("/static/", "", 1)
                    full_path = _STATIC_DIR / local_path
                    try:
                        if full_path.exists():
                            with open(full_path, "rb") as f:
                                return (local_path, f.read())
                    except Exception as e:
                        logger.error(f"Failed bundling local image {url}: {e}")
                    return None

                # Handle base64 encoded data URIs commonly saved by main.py
                if url.startswith("data:image/"):
                    try:
                        import base64
                        header, encoded = url.split(',', 1)
                        ext = "jpg"
                        if "png" in header.lower(): ext = "png"
                        elif "webp" in header.lower(): ext = "webp"
                        
                        img_data = base64.b64decode(encoded)
                        path_in_zip = f"thumbnails/{shortcode}.{ext}"
                        post_dict['thumbnail'] = f"/static/{path_in_zip}"
                        return (path_in_zip, img_data)
                    except Exception as e:
                        logger.error(f"Failed decoding base64 image for {shortcode}: {e}")
                        return None
                        
                ext = "jpg"
                if ".png" in url.lower(): ext = "png"
                elif ".webp" in url.lower(): ext = "webp"
                
                path_in_zip = f"thumbnails/{shortcode}.{ext}"
                try:
                    async with sem:
                        # The address comes from the saved page, so it can't be trusted
                        resp = await asyncio.to_thread(safe_get, url, timeout=12.0)
                        if resp.status_code == 200:
                            post_dict['thumbnail'] = f"/static/{path_in_zip}"
                            return (path_in_zip, resp.content)
                except Exception as e:
                    logger.warning(f"Failed to fetch thumbnail for {shortcode}: {e}")
                return None

            # Fetch all thumbnails concurrently in batches
            sem = asyncio.Semaphore(15)
            tasks = []
            for post in export_payload["posts"]:
                tasks.append(download_image(sem, post))
            
            downloaded_images = await asyncio.gather(*tasks)

            # Write everything to the zip sequentially to save RAM
            with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zip_file:
                # The export_payload now has updated 'thumbnail' fields pointing locally
                zip_file.writestr("superbrain_export.json", json.dumps(export_payload, default=str))
                for res in downloaded_images:
                    if res:
                        path_in_zip, content = res
                        zip_file.writestr(path_in_zip, content)
                        
            timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
            filename = f"superbrain_export_{timestamp}.zip"
            
            background_tasks.add_task(os.remove, zip_path)
            return FileResponse(zip_path, media_type="application/zip", filename=filename)
        
        # Default JSON response
        return export_payload
    except Exception as e:
        logger.error(f"Error exporting data: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/import")
async def import_data(
    data: dict,
    token: str = Depends(verify_token),
    mode: str = Query(default="merge", description="merge or replace")
):
    """
    Import data from JSON.
    - Requires API authentication
    - mode=merge: Add to existing data (skip duplicates by shortcode)
    - mode=replace: Replace all data (will clear database first)
    """
    return await _process_import_data(data, mode)

@app.post("/import/file")
async def import_data_file(
    file: UploadFile = File(...),
    token: str = Depends(verify_token),
    mode: str = Query(default="merge", description="merge or replace")
):
    """
    Import data from a ZIP or JSON file.
    - Requires API authentication
    - mode=merge or replace
    - Extracts thumbnails from ZIP archive if present
    """
    try:
        content = await file.read()
        
        # Check if it's a ZIP file
        if file.filename.endswith('.zip') or file.content_type == 'application/zip' or content.startswith(b'PK'):
            try:
                with zipfile.ZipFile(io.BytesIO(content)) as z:
                    # Look for superbrain_export.json or any json file
                    json_files = [name for name in z.namelist() if name.endswith('.json')]
                    
                    if not json_files:
                        raise HTTPException(status_code=400, detail="No JSON file found in the ZIP archive")
                    
                    # Prefer superbrain_export.json if it exists
                    target_file = "superbrain_export.json" if "superbrain_export.json" in json_files else json_files[0]
                    
                    with z.open(target_file) as f:
                        data = json.load(f)
                    
                    # Extract any custom image thumbnails from /thumbnails directory to the static folder mapped statically
                    thumbnails_dir = _STATIC_DIR / "thumbnails"
                    thumbnails_dir.mkdir(parents=True, exist_ok=True)
                    
                    for name in z.namelist():
                        if name.startswith("thumbnails/") and not name.endswith("/"):
                            img_filename = name.split("/")[-1]
                            with z.open(name) as zf, open(thumbnails_dir / img_filename, "wb") as out_f:
                                out_f.write(zf.read())
                                
            except zipfile.BadZipFile:
                raise HTTPException(status_code=400, detail="Invalid ZIP file")
        else:
            # Assume it's a direct JSON file
            try:
                data = json.loads(content.decode('utf-8'))
            except json.JSONDecodeError:
                raise HTTPException(status_code=400, detail="Invalid JSON file")
                
        return await _process_import_data(data, mode)
        
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Error processing import file: {e}")
        raise HTTPException(status_code=500, detail=f"Error processing file: {str(e)}")

async def _process_import_data(data: dict, mode: str):
    try:
        # Validate input data structure
        validated = ImportData.model_validate(data)

        if mode not in {"merge", "replace"}:
            raise HTTPException(status_code=400, detail="Invalid import mode. Use 'merge' or 'replace'.")

        db = get_db()

        imported_posts = 0
        skipped_posts = 0

        # Handle mode=replace
        if mode == "replace":
            logger.warning("Import mode=replace: clearing database first")
            conn = db._conn
            conn.execute("DELETE FROM analyses")
            conn.execute("DELETE FROM collections")
            conn.execute("DELETE FROM processing_queue")
            conn.execute("DELETE FROM group_jobs")
            # Ensure default Watch Later exists even if import has no collections
            now = datetime.utcnow().isoformat()
            conn.execute(
                "INSERT INTO collections (id, name, icon, post_ids, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
                ('default_watch_later', 'Watch Later', 'time', '[]', now, now)
            )
            conn.commit()

        # Import posts - validate and filter allowed fields
        posts = validated.posts or []
        for post in posts:
            shortcode = post.get("shortcode")
            if not shortcode:
                continue

            # Filter to only allowed fields (prevent arbitrary field injection)
            filtered_post = {k: v for k, v in post.items() if k in ALLOWED_POST_FIELDS}

            # Check if exists (for merge mode)
            existing = db.check_cache(shortcode)
            if existing and existing['in_library'] and mode == "merge":
                skipped_posts += 1
                continue

            # The AI's text from before the owner's edits. Older files don't
            # have it; there a later change means it is unknown ('').
            ai_original = post.get("ai_original")
            if "ai_original" not in post:
                analyzed, updated = post.get("analyzed_at"), post.get("updated_at")
                ai_original = "" if analyzed and str(updated or "") > str(analyzed) else None

            db.save_analysis(
                ai_original=ai_original if isinstance(ai_original, str) else None,
                shortcode=shortcode,
                url=filtered_post.get("url", ""),
                username=filtered_post.get("username", ""),
                title=filtered_post.get("title", ""),
                summary=filtered_post.get("summary", ""),
                tags=filtered_post.get("tags", []),
                music=filtered_post.get("music", ""),
                category=filtered_post.get("category", "other"),
                visual_analysis=filtered_post.get("visual_analysis", ""),
                audio_transcription=filtered_post.get("audio_transcription", ""),
                text_analysis=filtered_post.get("text_analysis", ""),
                likes=filtered_post.get("likes", 0),
                post_date=filtered_post.get("post_date"),
                content_type=filtered_post.get("content_type", "instagram"),
                thumbnail=filtered_post.get("thumbnail", ""),
            )
            db.save_to_library(shortcode)  # it may have been there only for a group
            imported_posts += 1

        # Import collections - validate and filter allowed fields
        collections = validated.collections or []
        imported_collections = 0
        for coll in collections:
            coll_id = coll.get("id")
            if not coll_id:
                continue

            post_ids = coll.get("post_ids")
            if post_ids is None:
                post_ids = coll.get("postIds", [])

            db.upsert_collection(
                collection_id=coll_id,
                name=coll.get("name", "Untitled"),
                icon=coll.get("icon", "folder"),
                post_ids=post_ids if isinstance(post_ids, list) else [],
                created_at=coll.get("created_at") or coll.get("createdAt"),
                updated_at=coll.get("updated_at") or coll.get("updatedAt"),
            )
            imported_collections += 1

        logger.info(f"📥 Import complete: {imported_posts} posts, {skipped_posts} skipped, {imported_collections} collections")

        return {
            "success": True,
            "imported_posts": imported_posts,
            "skipped_posts": skipped_posts,
            "imported_collections": imported_collections,
            "mode": mode
        }
    except Exception as e:
        logger.error(f"Error importing data: {e}")
        raise HTTPException(status_code=500, detail=str(e))


# ─────────────────────────────────────────────────────────────────
# "Save to my brain" (docs/GROUPS_PROTOCOL.md, 7)
# ─────────────────────────────────────────────────────────────────

_BLOB_PATH = re.compile(r"/g/v1/blobs/([A-Za-z0-9_-]{43})")


def _origin(address) -> Optional[str]:
    try:
        return group_records.normalize_origin(address)
    except ValueError:
        return None


def _library_thumbnail(address: str) -> Optional[bytes]:
    """A small JPEG of a group post's picture."""
    hosting = app.state.groups
    parts = urlsplit(address)
    found = _BLOB_PATH.fullmatch(parts.path)
    if found:
        name = found.group(1)
        data = hosting.store.blob(name)
        if data is None:
            origin = _origin(f"{parts.scheme}://{parts.netloc}")
            groups = filter(None, map(hosting.store.membership, hosting.store.groups()))
            hosts = {_origin(h["address"]) for m in groups for h in m.hosts if h["address"]}
            if origin in hosts:  # no redirects, and the hash must match
                data = hosting.client.blob(origin, name)
                if data is None or group_records.sha(data) != name:
                    return None
        if data is not None:
            address = "data:image/webp;base64," + base64.b64encode(data).decode()
    return make_thumbnail(address, _STATIC_DIR)


class LibraryRequest(BaseModel):
    url: str
    title: Optional[str] = None
    summary: Optional[str] = None
    tags: Optional[List[str]] = None
    category: Optional[str] = None
    content_type: Optional[str] = None  # ignored: the URL decides, as in /analyze
    thumbnail_url: Optional[str] = None


@app.post("/library")
async def add_to_library(request: LibraryRequest, token: str = Depends(verify_token)):
    """"Save to my brain": add a group's post without running the AI."""
    validation = None
    if len(request.url) <= 4096:
        validation = await asyncio.to_thread(open_link, get_db(), request.url)
    if not validation or not validation['valid']:
        error = validation['error'] if validation else "URL is too long"
        raise HTTPException(status_code=400, detail=f"Invalid URL: {error}")
    shortcode = validation['shortcode']

    db = get_db()
    existing = db.check_cache(shortcode)
    if not existing:
        thumbnail = ""
        address = request.thumbnail_url or ""
        if address.startswith(("https://", "http://")) and len(address) <= 2048:
            data = await asyncio.to_thread(_library_thumbnail, address)
            if data:
                thumbnail = "data:image/jpeg;base64," + base64.b64encode(data).decode()
        if db.add_library_post(
            shortcode, validation['url'],
            (request.title or "")[:500], (request.summary or "")[:20000],
            [tag[:100] for tag in (request.tags or [])[:30]],
            (request.category or "")[:50] or "other",
            validation['content_type'], thumbnail,
        ):
            return {"shortcode": shortcode, "already_saved": False}
        existing = db.check_cache(shortcode)  # saved by something else meanwhile

    # Never overwritten: it only goes into the library, if it isn't there
    already_saved = bool(existing['in_library']) and not existing['is_hidden']
    if existing['is_hidden']:
        db.restore_post(shortcode)
    db.save_to_library(shortcode)
    return {"shortcode": shortcode, "already_saved": already_saved}


# Settings endpoints for AI Providers and Instagram configuration
# These manage the .api_keys file and dynamically update the ModelRouter

class ProviderKeyUpdate(BaseModel):
    provider: str
    api_key: str

class OpenCodeSettings(BaseModel):
    plan: str
    text_model: Optional[str] = None
    vision_model: Optional[str] = None
    # Thinking levels; null picks a light one. Older apps don't send them.
    text_effort: Optional[str] = None
    vision_effort: Optional[str] = None

class InstagramCredentials(BaseModel):
    username: Optional[str] = None
    password: Optional[str] = None
    sessionid: Optional[str] = None

def get_config_path(filename: str) -> Path:
    """Get path to config directory files."""
    return Path(__file__).parent / "config" / filename

@app.get("/settings/ai-providers")
async def get_ai_providers(token: str = Depends(verify_token)):
    """
    Get available AI providers and their key status.
    - Requires API authentication
    """
    from core.model_router import get_router
    router = get_router()
    providers = router.get_available_providers()
    
    return {
        "success": True,
        "providers": {
            "groq": {
                "name": "Groq",
                "has_key": providers.get("groq", False),
                "key_hint": "gsk_..." if providers.get("groq") else None
            },
            "gemini": {
                "name": "Google Gemini",
                "has_key": providers.get("gemini", False),
                "key_hint": "AIza..." if providers.get("gemini") else None
            },
            "openrouter": {
                "name": "OpenRouter",
                "has_key": providers.get("openrouter", False),
                "key_hint": "sk-or-..." if providers.get("openrouter") else None
            },
            "opencode": {
                "name": "OpenCode",
                "has_key": providers.get("opencode", False),
                "key_hint": "oc_sk_..." if providers.get("opencode") else None
            },
            "ollama": {
                "name": "Ollama (Local)",
                "has_key": providers.get("ollama", False),
                "key_hint": None
            }
        }
    }

@app.post("/settings/ai-providers")
async def set_ai_provider_key(
    data: ProviderKeyUpdate,
    token: str = Depends(verify_token)
):
    """
    Set an API key for an AI provider.
    - Requires API authentication
    - provider: groq, gemini, openrouter, or opencode
    """
    from core import opencode
    from core.model_router import get_router
    import httpx
    
    valid_providers = ["groq", "gemini", "openrouter", "opencode"]
    provider_slug = data.provider.lower()
    if provider_slug not in valid_providers:
        raise HTTPException(
            status_code=400,
            detail=f"Invalid provider. Must be one of: {', '.join(valid_providers)}"
        )
    
    if not data.api_key or len(data.api_key.strip()) < 5:
        raise HTTPException(status_code=400, detail="Invalid API key format")
        
    # Validate API key explicitly
    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            if provider_slug == "groq":
                resp = await client.get("https://api.groq.com/openai/v1/models", headers={"Authorization": f"Bearer {data.api_key.strip()}"})
                if resp.status_code != 200:
                    raise HTTPException(status_code=401, detail="Invalid Groq API Key")
            elif provider_slug == "gemini":
                resp = await client.get(f"https://generativelanguage.googleapis.com/v1beta/models?key={data.api_key.strip()}")
                if resp.status_code != 200:
                    raise HTTPException(status_code=401, detail="Invalid Gemini API Key")
            elif provider_slug == "openrouter":
                resp = await client.get("https://openrouter.ai/api/v1/auth/key", headers={"Authorization": f"Bearer {data.api_key.strip()}"})
                if resp.status_code != 200:
                    raise HTTPException(status_code=401, detail="Invalid OpenRouter API Key")
            elif provider_slug == "opencode":
                await asyncio.to_thread(opencode.check_key, data.api_key.strip())
    except opencode.OpenCodeError as e:
        raise _opencode_http_error(e)
    except httpx.RequestError as e:
        raise HTTPException(status_code=502, detail=f"Network error validating API key: {e}")
    
    router = get_router()
    success = router.set_api_key(data.provider.lower(), data.api_key.strip())
    
    if success:
        logger.info(f"🔑 API key updated for {data.provider}")
        return {"success": True, "provider": data.provider, "message": "API key updated"}
    else:
        raise HTTPException(status_code=500, detail="Failed to save API key")

@app.delete("/settings/ai-providers/{provider}")
async def delete_ai_provider_key(
    provider: str,
    token: str = Depends(verify_token)
):
    """
    Delete an API key for an AI provider.
    - Requires API authentication
    """
    from core.model_router import get_router
    
    valid_providers = ["groq", "gemini", "openrouter", "opencode"]
    if provider.lower() not in valid_providers:
        raise HTTPException(
            status_code=400,
            detail=f"Invalid provider. Must be one of: {', '.join(valid_providers)}"
        )
    
    router = get_router()
    success = router.delete_api_key(provider.lower())
    
    if success:
        logger.info(f"🔑 API key deleted for {provider}")
        return {"success": True, "provider": provider, "message": "API key deleted"}
    else:
        raise HTTPException(status_code=500, detail="Failed to delete API key")

def _opencode_http_error(e: Exception) -> HTTPException:
    """
    Turn an OpenCodeError into an API error the app can show. A rejected key is
    a 400: here, 401 would mean the SuperBrain Access Token was wrong.
    """
    status = getattr(e, "status", 0)
    if status == 401:
        return HTTPException(status_code=400, detail="OpenCode rejected the API key")
    if status == 403:
        return HTTPException(status_code=400, detail=f"OpenCode: {e}")
    return HTTPException(status_code=502, detail=f"OpenCode: {e}")

def _opencode_plan(plan: str) -> str:
    from core import opencode
    if plan not in opencode.PLANS:
        raise HTTPException(status_code=400, detail=f"Invalid plan. Must be one of: {', '.join(opencode.PLANS)}")
    return plan

@app.get("/settings/opencode")
def get_opencode_settings(
    plan: Optional[str] = Query(None, description="zen or go. Defaults to the saved plan."),
    refresh: bool = Query(False, description="Fetch the model list again instead of using the 6-hour cache."),
    token: str = Depends(verify_token)
):
    """
    Get the OpenCode models available on a plan and the ones chosen for it.
    - Requires API authentication
    """
    from core import opencode
    from core.model_router import get_router

    router = get_router()
    settings = opencode.load_settings()
    plan = _opencode_plan(plan or settings["plan"])
    try:
        catalog = router.get_opencode_catalog(plan, refresh)
    except opencode.OpenCodeError as e:
        raise _opencode_http_error(e)

    is_active = plan == settings["plan"]
    errors = router.get_opencode_errors() if is_active else {}
    return {
        "success": True,
        "active_plan": settings["plan"],
        "plan": plan,
        "text_model": settings["models"][plan]["text"],
        "vision_model": settings["models"][plan]["vision"],
        "text_effort": settings["effort"][plan]["text"],
        "vision_effort": settings["effort"][plan]["vision"],
        "text_error": errors.get("text"),
        "vision_error": errors.get("vision"),
        "fetched_at": catalog["fetched_at"],
        "models": [
            {k: v for k, v in m.items() if k != "temperature"}
            for m in catalog["models"]
        ],
    }

@app.put("/settings/opencode")
def set_opencode_settings(data: OpenCodeSettings, token: str = Depends(verify_token)):
    """
    Choose the OpenCode plan, models and thinking levels. A null model leaves that task to
    the other providers. A level that isn't sent stays as it is while the model does.
    - Requires API authentication
    """
    from core import opencode
    from core.model_router import get_router

    router = get_router()
    plan = _opencode_plan(data.plan)
    try:
        models = {m["id"]: m for m in router.get_opencode_catalog(plan)["models"]}
        if plan == "go" and opencode.load_settings()["plan"] != "go":
            opencode.check_key(router._key("OPENCODE_API_KEY"), "go")
    except opencode.OpenCodeError as e:
        raise _opencode_http_error(e)

    for model_id in filter(None, (data.text_model, data.vision_model)):
        if model_id not in models:
            raise HTTPException(status_code=400, detail=f"{model_id} is not available on this plan")
    if data.vision_model and not models[data.vision_model]["vision"]:
        raise HTTPException(status_code=400, detail=f"{data.vision_model} can't read images")

    saved = opencode.load_settings()
    effort = {}
    for slot, model_id in (("text", data.text_model), ("vision", data.vision_model)):
        level = getattr(data, f"{slot}_effort")
        if f"{slot}_effort" not in data.model_fields_set and saved["models"][plan][slot] == model_id:
            level = saved["effort"][plan][slot]
        elif level and (not model_id or level not in models[model_id]["effort"]):
            raise HTTPException(status_code=400, detail=f"{model_id} has no thinking level '{level}'")
        effort[slot] = level

    router.set_opencode_models(plan, data.text_model, data.vision_model, effort["text"], effort["vision"])
    logger.info(f"🔀 OpenCode set to {plan}: text={data.text_model} ({effort['text'] or 'auto'}), "
                f"vision={data.vision_model} ({effort['vision'] or 'auto'})")
    return {"success": True, "message": "OpenCode models updated"}

@app.get("/settings/instagram")
async def get_instagram_credentials(token: str = Depends(verify_token)):
    """
    Get Instagram credentials (masked).
    - Requires API authentication
    """
    api_keys_file = get_config_path(".api_keys")
    
    username = None
    has_password = False
    
    if api_keys_file.exists():
        with open(api_keys_file, "r") as f:
            for line in f:
                if line.startswith("INSTAGRAM_USERNAME="):
                    username = line.split("=", 1)[1].strip()
                elif line.startswith("INSTAGRAM_PASSWORD="):
                    has_password = bool(line.split("=", 1)[1].strip())
    
    return {
        "success": True,
        "configured": username is not None and username != "",
        "username": username if username else None,
        "has_password": has_password
    }

@app.post("/settings/instagram")
async def set_instagram_credentials(
    data: InstagramCredentials,
    token: str = Depends(verify_token)
):
    """
    Set Instagram credentials.
    - Requires API authentication
    """
    sessionid = getattr(data, "sessionid", None)
    
    if not sessionid and (not data.username or not data.password):
        raise HTTPException(status_code=400, detail="Either login (username + password) OR Session ID is required")
        
    username_to_use = data.username or "session_user"
    
    api_keys_file = get_config_path(".api_keys")
    
    # Authenticate with Instagram first
    try:
        import instaloader
        L = instaloader.Instaloader()
        session_file = Path(__file__).parent / ".instaloader_session"
        if sessionid:
            L.context._session.cookies.set("sessionid", sessionid, domain=".instagram.com")
            L.context.username = username_to_use
            # To verify sessionid, attempt to get a profile to see if block is lifted
            try:
                L.get_profile("instagram")
            except Exception:
                # Some sessionids might have minor issues fetching profiles but work for posts, 
                # but getting "instagram" is generally safe. Ignore non-fatal if possible
                pass
        else:
            L.login(data.username, data.password)
            username_to_use = data.username
            
        L.save_session_to_file(str(session_file))
        logger.info(f"🍪 Instagram session successfully verified and saved for {username_to_use}")
    except instaloader.exceptions.BadCredentialsException:
        raise HTTPException(status_code=401, detail="Invalid username or password")
    except instaloader.exceptions.TwoFactorAuthRequiredException:
        raise HTTPException(status_code=401, detail="Two-factor auth blocked login. Please use Session ID cookie instead.")
    except instaloader.exceptions.ConnectionException as e:
        error_msg = str(e).lower()
        if "checkpoint" in error_msg or "challenge" in error_msg:
            raise HTTPException(status_code=401, detail="Instagram Checkpoint block. Please use Session ID cookie instead.")
        raise HTTPException(status_code=400, detail=f"Instagram connection error: {e}")
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to authenticate with Instagram: {e}")

    # Read existing content
    lines = []
    username_found = False
    password_found = False
    
    if api_keys_file.exists():
        with open(api_keys_file, "r") as f:
            for line in f:
                if line.startswith("INSTAGRAM_USERNAME="):
                    lines.append(f"INSTAGRAM_USERNAME={username_to_use}\n")
                    username_found = True
                elif line.startswith("INSTAGRAM_PASSWORD="):
                    if data.password:
                        lines.append(f"INSTAGRAM_PASSWORD={data.password}\n")
                    else:
                        lines.append("INSTAGRAM_PASSWORD=\n")
                    password_found = True
                else:
                    lines.append(line)
    
    if not username_found:
        lines.append(f"INSTAGRAM_USERNAME={username_to_use}\n")
    if not password_found:
        if data.password:
            lines.append(f"INSTAGRAM_PASSWORD={data.password}\n")
        else:
            lines.append("INSTAGRAM_PASSWORD=\n")
    
    with open(api_keys_file, "w") as f:
        f.writelines(lines)
        
    logger.info(f"📸 Instagram credentials updated for {username_to_use}")
    
    return {
        "success": True,
        "username": username_to_use,
        "message": "Instagram credentials updated"
    }

@app.delete("/settings/instagram")
async def delete_instagram_credentials(token: str = Depends(verify_token)):
    """
    Delete Instagram credentials.
    - Requires API authentication
    """
    api_keys_file = get_config_path(".api_keys")
    
    if api_keys_file.exists():
        lines = []
        with open(api_keys_file, "r") as f:
            for line in f:
                if not line.startswith("INSTAGRAM_USERNAME=") and not line.startswith("INSTAGRAM_PASSWORD="):
                    lines.append(line)
        
        with open(api_keys_file, "w") as f:
            f.writelines(lines)
    
    logger.info("📸 Instagram credentials deleted")
    
    return {"success": True, "message": "Instagram credentials deleted"}


if __name__ == "__main__":
    import uvicorn
    print("🚀 Starting SuperBrain API...")
    print("📖 API Docs: http://localhost:5000/docs")
    print("🔍 Interactive: http://localhost:5000/redoc")
    uvicorn.run("api:app", host="0.0.0.0", port=5000, reload=False)

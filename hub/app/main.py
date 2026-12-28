"""The application."""

import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI

from . import errors, logs
from .config import Settings
from .db import make_engine
from .mail import Background, Mailer
from .middleware import Guard
from .routers import (
    auth,
    changes,
    groups,
    hub,
    images,
    invite_page,
    joining,
    me,
    people,
    servers,
    sharing,
)


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or Settings.from_env()
    logging.getLogger("hub").setLevel(logging.INFO)
    logs.install()
    if settings.dev_log_login_codes:
        logging.getLogger("hub").warning(
            "DEV_LOG_LOGIN_CODES is on: sign-in codes are printed here. Never use it for real people"
        )
    settings.image_dir.mkdir(parents=True, exist_ok=True)
    engine = make_engine(settings.database_url)
    background = Background()

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        yield
        background.close()
        engine.dispose()

    app = FastAPI(
        title="SuperBrain Hub",
        lifespan=lifespan,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
        redirect_slashes=False,
    )
    app.state.settings = settings
    app.state.engine = engine
    app.state.background = background
    app.state.mailer = Mailer(settings)
    errors.install_handlers(app)
    app.add_middleware(Guard)

    # One router per area of API.md.
    for module in (hub, auth, me, people, groups, joining, sharing, changes, servers, images):
        app.include_router(module.router, prefix="/v1")
    app.include_router(invite_page.router)  # /i/{code} is not under /v1
    return app

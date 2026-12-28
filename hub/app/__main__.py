"""Run the hub: `python -m app`. Settings come from the environment."""

import sys

import uvicorn

from .config import Settings, SettingsError
from .main import create_app


def main() -> None:
    try:
        settings = Settings.from_env()
    except SettingsError as error:
        sys.exit(f"Settings: {error}")
    uvicorn.run(
        create_app(settings),
        host=settings.host,
        port=settings.port,
        # The hub reads X-Forwarded-For itself, counting TRUSTED_PROXIES.
        proxy_headers=False,
        # Paths can hold invite codes.
        access_log=False,
        server_header=False,
        # Ends long polls in time for a container's 10-second stop.
        timeout_graceful_shutdown=6,
    )


if __name__ == "__main__":
    main()

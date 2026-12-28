"""Keep secrets that travel in paths out of uvicorn's access log."""

import logging
import re

_SECRET_PATH = re.compile(r"(/(?:i|invites|images)/)[^/]+")


class RedactPaths(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        args = record.args
        if isinstance(args, tuple) and len(args) == 5:
            path = str(args[2]).split("?", 1)[0]
            record.args = (args[0], args[1], _SECRET_PATH.sub(r"\1[hidden]", path), args[3], args[4])
        return True


def install() -> None:
    access = logging.getLogger("uvicorn.access")
    if not any(isinstance(existing, RedactPaths) for existing in access.filters):
        access.addFilter(RedactPaths())

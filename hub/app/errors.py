"""The one error shape: {"error": {"code", "message"}}."""

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException


class ApiError(Exception):
    def __init__(self, status: int, code: str, message: str, *, headers=None, extra=None):
        super().__init__(code)
        self.status = status
        self.code = code
        self.message = message
        self.headers = headers
        self.extra = extra or {}


def error_response(status: int, code: str, message: str, *, headers=None, extra=None):
    body = {"error": {"code": code, "message": message, **(extra or {})}}
    return JSONResponse(body, status_code=status, headers=headers)


def unauthorized() -> ApiError:
    return ApiError(401, "unauthorized", "Sign in again", headers={"WWW-Authenticate": "Bearer"})


def forbidden(message: str = "You may not do this") -> ApiError:
    return ApiError(403, "forbidden", message)


def not_found() -> ApiError:
    return ApiError(404, "not_found", "Not found")


def invalid(message: str = "Invalid input", code: str = "invalid") -> ApiError:
    return ApiError(422, code, message)


def install_handlers(app: FastAPI) -> None:
    @app.exception_handler(ApiError)
    async def api_error(request: Request, error: ApiError):
        return error_response(
            error.status, error.code, error.message, headers=error.headers, extra=error.extra
        )

    @app.exception_handler(RequestValidationError)
    async def bad_input(request: Request, error: RequestValidationError):
        # Names the field only: the value may be a code or an email address.
        first = error.errors()[0] if error.errors() else {}
        field = ".".join(str(part) for part in first.get("loc", ())[1:])
        return error_response(422, "invalid", f"Invalid input: {field}" if field else "Invalid input")

    @app.exception_handler(HTTPException)
    async def http_error(request: Request, error: HTTPException):
        if error.status_code in (404, 405):
            return error_response(404, "not_found", "Not found")
        return error_response(422, "invalid", "Invalid input")

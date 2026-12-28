"""Sign-in: a 6-digit code by email, exchanged for a phone key."""

import hmac
import secrets
import uuid
from datetime import timedelta

from fastapi import APIRouter, FastAPI, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy import delete, select, update
from sqlalchemy.orm import Session

from .. import ratelimit, serialize, validate
from ..config import Settings
from ..deps import Db, Phone
from ..errors import ApiError
from ..models import Device, Invite, LoginCode, User
from ..security import keyed_hash, new_login_code, new_phone_key, now, token_hash

router = APIRouter()

CODE_LIFE = timedelta(minutes=10)
MAX_TRIES = 5


class CodeBody(BaseModel):
    email: str = Field(max_length=300)
    invite: str | None = Field(None, max_length=200)


class VerifyBody(BaseModel):
    email: str = Field(max_length=300)
    request_id: str = Field(max_length=100)
    code: str = Field(max_length=20)
    device_name: str = Field(max_length=300)
    invite: str | None = Field(None, max_length=200)


def _account(db: Session, email: str) -> User | None:
    return db.scalar(select(User).where(User.email == email))


def _may_sign_up(db: Session, settings: Settings, email: str, invite: str | None) -> bool:
    if settings.signup == "open" or email in settings.allowed_emails:
        return True
    if not invite:
        return False
    return (
        db.scalar(
            select(Invite.id).where(
                Invite.code_hash == token_hash(invite), Invite.expires_at > now()
            )
        )
        is not None
    )


def _send_code(app: FastAPI, request_id: uuid.UUID, email: str, invite: str | None) -> None:
    """Everything that depends on who is asking happens here, after the reply."""
    settings = app.state.settings
    at = now()
    ratelimit.forget_old(app.state.engine)
    with Session(app.state.engine) as db:
        db.execute(delete(LoginCode).where(LoginCode.expires_at < at))
        allowed = _account(db, email) is not None or _may_sign_up(db, settings, email, invite)
        # Someone who may not sign in gets a row no code matches, so that
        # /auth/verify takes the same time for them as for anyone else.
        code = new_login_code()
        stored = (
            keyed_hash(settings.secret_key, "code", email, code)
            if allowed
            else secrets.token_bytes(32)
        )
        db.add(
            LoginCode(id=request_id, email=email, code_hash=stored, expires_at=at + CODE_LIFE)
        )
        db.commit()
    if allowed:
        app.state.mailer.send_code(email, code)


@router.post("/auth/code", status_code=202)
def ask_for_code(body: CodeBody, request: Request, db: Db):
    email = validate.email(body.email)
    address = ratelimit.client_address(request)
    ratelimit.hit(db, request, "code_address", address)
    ratelimit.hit(db, request, "code_email_hour", f"{email} {address}")
    ratelimit.hit(db, request, "code_email_day", f"{email} {address}")
    ratelimit.hit(db, request, "code_everyone_hour", email)
    ratelimit.hit(db, request, "code_everyone_day", email)
    # Tries are counted per request, so a stranger can't use up someone else's.
    request_id = uuid.uuid4()
    request.app.state.background.submit(_send_code, request.app, request_id, email, body.invite)
    return {"request_id": str(request_id)}


def _wrong_code() -> ApiError:
    return ApiError(401, "code_invalid", "That code is wrong or has expired")


@router.post("/auth/verify")
def verify(body: VerifyBody, request: Request, db: Db):
    settings = request.app.state.settings
    email = validate.email(body.email)
    device_name = validate.line(body.device_name, 100, "Device name")
    ratelimit.hit(db, request, "verify_address", ratelimit.client_address(request))

    try:
        request_id = uuid.UUID(body.request_id)
    except ValueError:
        raise _wrong_code() from None

    # Counting the try first locks the row, so parallel guesses queue up here.
    stored = db.scalar(
        update(LoginCode)
        .where(
            LoginCode.id == request_id,
            LoginCode.email == email,
            LoginCode.attempts < MAX_TRIES,
            LoginCode.expires_at > now(),
        )
        .values(attempts=LoginCode.attempts + 1)
        .returning(LoginCode.code_hash)
    )
    guess = keyed_hash(settings.secret_key, "code", email, body.code.strip())
    if stored is None or not hmac.compare_digest(stored, guess):
        db.commit()
        raise _wrong_code()

    user = _account(db, email)
    is_new = user is None
    if is_new:
        if not _may_sign_up(db, settings, email, body.invite):
            db.commit()
            raise _wrong_code()
        user = User(email=email, name=email.split("@")[0][:50], created_at=now())
        db.add(user)
        db.flush()
    db.execute(delete(LoginCode).where(LoginCode.email == email))  # one use

    key = new_phone_key()
    db.add(
        Device(
            user_id=user.id,
            key_hash=token_hash(key),
            name=device_name,
            created_at=now(),
            last_seen=now(),
        )
    )
    db.commit()
    return {"key": key, "user": serialize.me(settings, user), "is_new": is_new}


@router.delete("/auth/session", status_code=204)
def sign_out(caller: Phone, db: Db):
    db.execute(delete(Device).where(Device.id == caller.device.id))
    db.commit()
    return Response(status_code=204)

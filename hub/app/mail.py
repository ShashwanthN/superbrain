"""Sending sign-in codes, away from the request that asked for them."""

import logging
import smtplib
import ssl
import threading
from concurrent.futures import Future, ThreadPoolExecutor, wait
from email.message import EmailMessage

from .config import Settings

log = logging.getLogger("hub")

MAX_WAITING = 1000


class Background:
    """A few threads for work that must not slow down, or show in, a reply."""

    def __init__(self) -> None:
        self._pool = ThreadPoolExecutor(max_workers=4, thread_name_prefix="hub-background")
        self._lock = threading.Lock()
        self._waiting: set[Future] = set()

    def submit(self, job, *args) -> None:
        with self._lock:
            if len(self._waiting) >= MAX_WAITING:
                log.error("Too much background work waiting; dropping a job")
                return
            future = self._pool.submit(self._run, job, *args)
            self._waiting.add(future)
        future.add_done_callback(self._done)

    def _done(self, future: Future) -> None:
        with self._lock:
            self._waiting.discard(future)

    @staticmethod
    def _run(job, *args) -> None:
        try:
            job(*args)
        except Exception as error:
            # The message could hold an address or a code, so only the type is logged.
            log.error("Background job failed: %s", type(error).__name__)

    def drain(self) -> None:
        with self._lock:
            waiting = list(self._waiting)
        wait(waiting, timeout=30)

    def close(self) -> None:
        self._pool.shutdown(wait=True)


class Mailer:
    def __init__(self, settings: Settings) -> None:
        self.settings = settings

    def send_code(self, email: str, code: str) -> None:
        smtp = self.settings.smtp
        if smtp is None:
            # DEV_LOG_LOGIN_CODES, checked when the settings were read.
            log.warning("DEV_LOG_LOGIN_CODES: sign-in code %s", code)
            return
        message = EmailMessage()
        message["Subject"] = f"Your {self.settings.hub_name} sign-in code"
        message["From"] = smtp.sender
        message["To"] = email
        message.set_content(
            f"Your sign-in code is {code}\n\n"
            f"Enter it only to sign in to {self.settings.public_url}. If the app shows another "
            "address, someone is trying to get into your account.\n\n"
            "It works for 10 minutes. If you didn't ask for it, ignore this message.\n"
        )
        context = ssl.create_default_context()
        if smtp.security == "tls":
            connection = smtplib.SMTP_SSL(smtp.host, smtp.port, timeout=20, context=context)
        else:
            connection = smtplib.SMTP(smtp.host, smtp.port, timeout=20)
        with connection:
            if smtp.security == "starttls":
                connection.starttls(context=context)
            if smtp.user:
                connection.login(smtp.user, smtp.password or "")
            connection.send_message(message)

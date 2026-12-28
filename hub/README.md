# SuperBrain hub

The central service for Groups: accounts, public profiles, groups, join requests,
invite links, the links shared into groups, and the jobs that linked SuperBrain
servers do to summarise them. The contract is [API.md](API.md). Python 3.12,
FastAPI and Postgres.

To host one with Docker Compose, follow [DEPLOY.md](DEPLOY.md).

## Run it locally

Needs [uv](https://docs.astral.sh/uv/) and a Postgres server. From `hub/`:

```sh
uv venv --python 3.12 .venv
VIRTUAL_ENV=.venv uv pip sync requirements.txt
createdb hub
cp .env.example .env    # then edit it
set -a; . ./.env; set +a
.venv/bin/alembic upgrade head
.venv/bin/python -m app
```

For a first try, in `.env` empty `SMTP_HOST` and `SMTP_FROM`, set
`DEV_LOG_LOGIN_CODES=true` and `PUBLIC_URL=http://localhost:8000`, set
`SECRET_KEY`, and point `DATABASE_URL` at your database. Check it with
`curl http://localhost:8000/v1/hub`.

Start it with `python -m app`. If you run uvicorn yourself, pass
`--factory app.main:create_app --no-proxy-headers --no-access-log`: uvicorn's own
proxy handling would let callers forge their address, and access logs should not
record who looked at what. Any proxy in front must also keep `/i/...`,
`/v1/invites/...` and `/v1/images/...` paths out of its logs, since they are
secrets, and append a bare IP address to `X-Forwarded-For`.

Several processes can share one database and image folder; rate limits live in
Postgres. After pulling new code, run `alembic upgrade head` again.

## Run the tests

```sh
VIRTUAL_ENV=.venv uv pip sync requirements-dev.txt
.venv/bin/pytest
```

The tests start their own throwaway Postgres cluster in `/tmp` and stop it
afterwards; no existing database is touched. They look for `initdb` and `pg_ctl`
in `/opt/homebrew/bin`, then on `PATH`; set `PG_BIN` to use another folder.

To change dependencies, edit `requirements.in` or `requirements-dev.in`, then run
`uv pip compile <file>.in -o <file>.txt --universal --python-version 3.12`.

## Settings

All come from environment variables; see [.env.example](.env.example).

| Variable | Default | Meaning |
|---|---|---|
| `DATABASE_URL` | required | Postgres address |
| `PUBLIC_URL` | required | Origin used in invite and image links |
| `SECRET_KEY` | required | 32 characters or more; keys the hashes of codes |
| `IMAGE_DIR` | required | Where photos are stored |
| `HUB_NAME` | `SuperBrain Hub` | Name shown in the app and in mail |
| `SIGNUP` | `closed` | `closed` or `open` |
| `ALLOWED_EMAILS` | empty | Addresses that may sign up while closed |
| `TRUSTED_PROXIES` | `0` | Proxies in front that append to `X-Forwarded-For` |
| `HOST`, `PORT` | `127.0.0.1`, `8000` | Where `python -m app` listens |
| `SMTP_HOST`, `SMTP_FROM` | required | Mail server and sender |
| `SMTP_PORT` | `587`, or `465` for `tls` | |
| `SMTP_SECURITY` | `starttls` | `starttls`, `tls` or `none` |
| `SMTP_USER`, `SMTP_PASSWORD` | empty | Mail sign-in, if needed |
| `DEV_LOG_LOGIN_CODES` | `false` | Development only: print codes to the log instead of sending them |

## Limits

| What | Limit |
|---|---|
| Code requests | 20 an hour per address (IPv6: per /64); 5 an hour and 10 a day per email |
| Code checks | 60 an hour per address; 5 tries per code |
| Invite lookups and pages | 120 an hour per address |
| Handle searches | 60 a minute per person |
| Join requests, invite links | 100 a day each per person |
| Photo uploads | 30 an hour per person |
| Shares and undos | 600 an hour per person |
| Retrying a failed post | 100 a day per person |
| Servers | 10 per person; 50 links a day |
| Job claims | 1200 an hour per server |
| Job renewals, results and failures | 1200 an hour per server |

## How sharing behaves

- The hub never opens a shared link or looks its host up. [app/links.py](app/links.py)
  repeats the ID rules of the server's `validate_link`; `shared/link_ids.json`
  tests both.
- A post stays, with the sharer's name, when they leave or are removed. Deleting an
  account removes their shares, and the posts nobody else shared.
- A job goes only to servers of people who shared the post and are still in the
  group. A lease that runs out needs no background worker: the job is free again,
  and after the third one the post is marked failed when changes are next read.
- Each group's change counter follows the clock in milliseconds. After a database
  restore, new changes still reach phones, and a phone whose cursor is ahead of the
  hub starts that group again. Posts lost in the restore stay on phones that had
  them.

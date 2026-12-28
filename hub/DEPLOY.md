# Hosting a hub for friends

This runs the hub with Docker Compose: Postgres for the database, the hub
itself, and Caddy in front for HTTPS. Caddy gets and renews the certificate
for your domain automatically.

## What you need

- A domain name with an A and/or AAAA record pointing at the machine. Caddy
  needs to reach port 80 from the internet to get a certificate, and visitors
  need port 443.
- A machine with Docker Engine and the Compose plugin (`docker compose
  version`). Any small Linux server works. A home machine works if you forward
  ports 80 and 443 on your router to it (and keep its address, or use dynamic
  DNS); otherwise put it behind a tunnel that carries those ports
  (see [Behind a tunnel](#behind-a-tunnel)).
- An email account or SMTP relay that can send mail, with its server name,
  port, security mode, username, password and a sender address. The hub uses
  it to send sign-in codes.

## Start from zero

1. Install Docker Engine and the Docker Compose plugin using the instructions
   for your Linux distribution, then check:

   ```sh
   docker compose version
   ```

2. Get the code and enter the hub folder:

   ```sh
   git clone <your-repository-url> superbrain
   cd superbrain/hub
   ```

3. Create the settings file and fill it in:

   ```sh
   cp .env.docker.example .env
   openssl rand -hex 32
   ```

   Put the printed value in `SECRET_KEY`, set `DOMAIN` and `PUBLIC_URL`
   (`https://` plus your domain), set `POSTGRES_PASSWORD` to letters and digits
   only (`openssl rand -hex 24` makes one), fill in the `SMTP_*` values, and set `ALLOWED_EMAILS` to your own
   email address. Keep `.env` private: it holds the secret key, the database
   password and the mail password.

4. If the machine has a firewall, allow web traffic:

   ```sh
   sudo ufw allow 80/tcp
   sudo ufw allow 443/tcp
   sudo ufw allow 443/udp
   ```

5. Build and start everything:

   ```sh
   docker compose up -d --build
   ```

   The hub runs `alembic upgrade head` on every start, so the database schema
   is created and updated for you.

## Check it works

```sh
docker compose ps
curl https://your.domain/v1/hub
docker compose logs hub
```

`docker compose ps` should show `db` and `hub` healthy and `proxy` running.
The curl should print `{"name": "...", "api_version": 1, "signup": "closed"}`.
The first certificate can take a minute; if curl fails with a TLS error, wait
and try again, and check `docker compose logs proxy`.

## Getting the first person in

Sign-up is closed by default. Put the first person's email address in
`ALLOWED_EMAILS` in `.env` (comma-separated for several), then apply it:

```sh
docker compose up -d
```

In the SuperBrain app, that person goes to Settings, adds a hub, enters your
domain and signs in with the code sent to their address. After that they can
create a group and invite others by link, or you can add more addresses to
`ALLOWED_EMAILS`. Setting `SIGNUP=open` lets anyone sign up.

## Behind a tunnel

A tunnel hides visitors' addresses: Caddy sees the tunnel's address for
everyone. The whole hub then shares one limit of 20 sign-in codes an hour,
and one person can use it up. If your tunnel adds an `X-Forwarded-For` header
(HTTP tunnels do, plain TCP ones don't), you can fix that:

1. In `Caddyfile`, add this inside the first `{ }` block, with the address the
   tunnel connects from:

   ```
   servers {
   	trusted_proxies static 192.0.2.10
   }
   ```

2. In `compose.yml`, set `TRUSTED_PROXIES: "2"`.

Only do this if nobody can reach Caddy except through the tunnel. Otherwise
callers could make up their address.

## Updating

Make a backup first (see below). Then, in the `hub` folder:

```sh
git pull
docker compose build hub
docker compose up -d
docker compose logs hub
```

The database is updated when the hub starts. Certificates and data stay in
place.

## Backup

Back up the database, the uploaded images, and `.env` (store `.env` somewhere
private). Stopping the hub during the backup keeps the database dump and the
image archive in step. The files hold every member's email address, so they go
outside the repository, readable only by you:

```sh
umask 077
mkdir -p ~/hub-backups
docker compose stop hub
docker compose exec -T db sh -c 'pg_dump -U "$POSTGRES_USER" "$POSTGRES_DB"' > ~/hub-backups/hub-db-$(date +%F).sql
docker compose run --rm --no-deps -T hub tar czf - -C /data/images . > ~/hub-backups/hub-images-$(date +%F).tar.gz
docker compose start hub
```

## Restore

This replaces everything the hub holds now. On the same machine, or a fresh
install with the same `.env` and code:

```sh
docker compose stop hub
docker compose exec -T db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "DROP SCHEMA public CASCADE; CREATE SCHEMA public;"'
docker compose exec -T db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1' < ~/hub-backups/hub-db-YYYY-MM-DD.sql
docker compose run --rm --no-deps -T hub tar xzf - -C /data/images < ~/hub-backups/hub-images-YYYY-MM-DD.tar.gz
docker compose start hub
```

On a fresh machine run `docker compose up -d db` first (only the database),
then restore, then `docker compose up -d` to start the hub and proxy. Use the
same `SECRET_KEY` in `.env` if you kept it.

## What you are responsible for

You hold other people's email addresses, their profiles, groups and shared
posts, and the photos they upload, all in the database and images volume on
this machine. Keep the machine patched, keep `.env` and backups private, and
delete someone's data when they ask. You also control the domain, the mail
account and who may sign up.

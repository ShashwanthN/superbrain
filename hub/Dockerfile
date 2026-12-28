FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    HOST=0.0.0.0 \
    PORT=8000 \
    IMAGE_DIR=/data/images

WORKDIR /app

COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt \
 && groupadd --gid 10001 hub \
 && useradd --uid 10001 --gid 10001 --no-create-home --home-dir /app --shell /usr/sbin/nologin hub \
 && mkdir -p /data/images \
 && chown -R hub:hub /data/images

COPY app ./app
COPY migrations ./migrations
COPY alembic.ini ./

USER hub

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD python -c 'import os, urllib.request; urllib.request.urlopen("http://127.0.0.1:%s/v1/hub" % os.environ.get("PORT", "8000"), timeout=4)'

CMD ["sh", "-c", "alembic upgrade head && exec python -m app"]

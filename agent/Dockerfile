FROM python:3.12-slim-bookworm AS base
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 PIP_NO_CACHE_DIR=1
WORKDIR /srv/agent
COPY requirements.txt ./
RUN pip install -r requirements.txt && groupadd -g 10001 agent && useradd -u 10001 -g agent -M agent \
    && install -d -o 10001 -g 10001 -m 0700 /data/agent/spool /notes
COPY app/ ./app/
USER 10001:10001

FROM base AS media
USER root
COPY requirements-media.txt ./
RUN pip install -r requirements-media.txt && mkdir /models && chown 10001:10001 /models
USER 10001:10001

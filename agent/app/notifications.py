"""Shared delivery of durable job receipts to the IM gateway."""

import logging
import os

import httpx

LOG = logging.getLogger(__name__)


async def deliver_notice(client, token, notice):
    try:
        response = await client.post(
            os.getenv("ASTRBOT_CALLBACK_URL") or "http://astrbot:8129/note-capture/result",
            headers={"X-Callback-Token": token},
            json={**dict(notice), "id": str(notice["id"])},
            follow_redirects=False,
        )
        response.raise_for_status()
    except httpx.HTTPError:
        LOG.warning("Notification delivery pending for job %s", notice["id"])
        return False
    return True

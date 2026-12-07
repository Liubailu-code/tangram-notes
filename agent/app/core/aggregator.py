"""Shared limits for the durable image-led capture window."""

QUIET_SECONDS = 6
MAX_WAIT_SECONDS = 20
MAX_BATCH_IMAGES = 9
MAX_BATCH_TEXT = 20_000


def append_text(previous: str, incoming: str) -> str:
    return "\n\n".join(filter(None, (previous, incoming)))


def fits_batch(text: str, image_count: int) -> bool:
    return len(text) <= MAX_BATCH_TEXT and image_count <= MAX_BATCH_IMAGES


def available_at(now: float, started_at: float) -> float:
    return min(now + QUIET_SECONDS, started_at + MAX_WAIT_SECONDS)

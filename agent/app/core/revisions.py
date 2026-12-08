"""Stable note keys for original and reprocessed archives."""

REGROUP_WINDOW_SECONDS = 48 * 3600


def note_key(revision, index):
    return f"{revision}:{index}" if revision else str(index)


def output_revision(job):
    if job.get("control_command") in {"split", "merge"}:
        return job.get("control_revision") or ""
    return ""

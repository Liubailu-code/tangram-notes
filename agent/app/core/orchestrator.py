"""Archive capture batches using a durable plan shared by both workers."""

import asyncio
import json
from uuid import UUID, uuid5

from ..extractors.image_vlm import preextract
from ..processing import ProcessingError, process
from .models import CaptureBatch, GroupPlan, RawCaptureItem
from .organizer import capture_title
from .revisions import note_key, output_revision
from .splitter import explicitly_grouped, infer_groups, plan_groups


def build_plan(batch: CaptureBatch) -> GroupPlan:
    return plan_groups(batch)


async def process_capture(job, client, notes, llm, vlm, media_enabled, store):
    if error := job.get("asset_error"):
        raise ProcessingError(error, retry=error == "asset_read_error")
    images = job["images"]
    revision = output_revision(job)
    mode = job.get("control_command") if revision else None
    if len(images) < 2:
        if revision:
            raise ProcessingError("regroup_assets_unavailable", retry=False)
        if any(image is None for image in images):
            raise ProcessingError("missing_image_asset")
        return await process(job, client, notes, llm, vlm, media_enabled)

    groups = await store.list_notes(job["id"], revision)
    previews = None
    if not groups:
        if not revision and job.get("attempts", 1) > 1 and (existing := await notes.existing(job)):
            return existing, job.get("warning")
        if any(image is None for image in images):
            raise ProcessingError("regroup_assets_unavailable" if revision else "missing_image_asset",
                                  retry=not revision)
        batch = CaptureBatch(items=[RawCaptureItem(images=(image,)) for image in images])
        plan = build_plan(batch)
        if mode == "split":
            plan = GroupPlan(tuple((i,) for i in range(len(images))), "manual_split")
        elif not revision and not job["video_url"] and llm.url and vlm.url and not explicitly_grouped(job["original_text"]):
            previews = await preextract(images, vlm)
            if all(preview.get("ocr_excerpt") or preview.get("topic") for preview in previews):
                plan = await infer_groups(batch, llm, previews, caption=job["original_text"])
        batch_id = UUID(str(job["id"]))
        targets = [
            (uuid5(batch_id, f"regroup:{revision}:{i}") if revision else
             batch_id if len(plan.groups) == 1 else uuid5(batch_id, f"capture-note:{i}"), indexes)
            for i, indexes in enumerate(plan.groups)
        ]
        if not await store.save_plan(job, targets):
            raise ProcessingError("stale_batch_lease")
        groups = await store.list_notes(job["id"], revision)

    results = []
    for index, group in enumerate(groups, 1):
        fields = {"title": group["title"], "path": group["path"],
                  "tags": json.loads(group["tags"]), "warning": group["warning"]}
        document = group["document_id"]
        if group["state"] != "succeeded":
            indexes = json.loads(group["image_indexes"])
            selected = [images[i] for i in indexes]
            # Allow recovery of an existing note even if its source assets have expired.
            child = {**job, "id": group["id"], "pool": None, "images": selected,
                     "warning": group["warning"], "note_path": group["path"], "note_title": group["title"],
                     "note_tags": tuple(fields["tags"]), "note_prepared": group["path"] is not None}
            if revision:
                marker = f"第 {index} 篇" if mode == "split" else "合并版"
                child["revision_label"] = f"拆分后的{marker}，共 {len(groups)} 篇" if mode == "split" else marker
                if not child["note_prepared"]:
                    child["note_title"] = f"{capture_title(job)} - {marker}"
            if previews is not None:
                child["image_descriptions"] = ["\n".join(previews[i].values()) for i in indexes]

            async def checkpoint(note, warning, *, note_id=group["id"]):
                note["note_title"] = note.get("note_title") or capture_title(note)
                if not await store.save_note(job, note_id, title=note["note_title"],
                                             path=note.get("note_path") or "Inbox", tags=note.get("note_tags", ()),
                                             warning=warning):
                    raise ProcessingError("stale_batch_lease")

            try:
                document, warning = await process(child, client, notes, llm, vlm, media_enabled, checkpoint=checkpoint)
            except ProcessingError as error:
                if revision and str(error) == "missing_image_asset":
                    raise ProcessingError("regroup_assets_unavailable", retry=False) from error
                raise
            fields = {"title": child.get("note_title"), "path": child.get("note_path") or "Inbox",
                      "tags": child.get("note_tags", ()), "warning": warning}
            if not await store.save_note(job, group["id"], document=document, **fields):
                raise ProcessingError("stale_batch_lease")
        results.append((document, fields))

    document, first = results[0]
    job.update(note_title=first["title"], note_path=first["path"], note_tags=first["tags"],
               group_count=len(results), group_reason=f"manual_{mode}" if revision else
               "semantic_split" if len(results) > 1 else "merged_capture")
    warnings = dict.fromkeys(code for _, note in results for code in (note["warning"] or "").split(",") if code)
    return document, ",".join(warnings) or None


def completed_documents(rows):
    return [{"note_index": int(row["note_key"].rsplit(":", 1)[-1]) + 1, "document_id": row["document_id"],
             "title": row["title"], "path": row["path"],
             "tags": json.loads(row["tags"])} for row in rows if row["state"] == "succeeded"]


async def apply_move(job, notes, list_notes, finish):
    index = job.get("control_note") or 1
    try:
        revision = job.get("active_revision") or ""
        groups = await list_notes(job["id"], revision)
        target = next((row for row in groups if row["note_key"] == note_key(revision, index - 1)
                       and row["state"] == "succeeded"), None)
        capture_id = str(target["id"] if target else job["id"])
        document = target["document_id"] if target else job["document_id"]
        if not document or (index != 1 and target is None):
            raise ProcessingError("move_note_not_found", retry=False)
        async with asyncio.timeout(30):
            moved = await notes.move_note(capture_id, document, job["control_path"])
    except ProcessingError as error:
        await finish(job, error=str(error), retry=error.retry)
    except Exception:
        await finish(job, error="move_unavailable")
    else:
        await finish(job, document=moved)


async def apply_regroup(job, client, notes, llm, vlm, store, finish):
    try:
        if not output_revision(job):
            raise ProcessingError("regroup_request_missing_revision", retry=False)
        async with asyncio.timeout(1740):
            document, warning = await process_capture(job, client, notes, llm, vlm, False, store)
    except ProcessingError as error:
        await finish(job, error=str(error), retry=error.retry)
    except Exception:
        await finish(job, error="regroup_unavailable")
    else:
        await finish(job, document=document, warning=warning)

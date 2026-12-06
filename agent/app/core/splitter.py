"""Deterministic baseline splitter; AI implementations can replace the planner."""

from __future__ import annotations

from .models import CaptureBatch, GroupPlan


def plan_groups(batch: CaptureBatch) -> GroupPlan:
    count = len(batch.items)
    if count <= 1:
        return GroupPlan((tuple(range(count)),), "single item")
    # Without a VLM/LLM signal, preserving a batch as one note is the least
    # surprising and reversible fallback described by the deployment plan.
    return GroupPlan((tuple(range(count)),), "no AI configured; merged batch")

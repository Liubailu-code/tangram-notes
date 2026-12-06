"""Dependency-light orchestration helpers for future batch workers."""

from .models import CaptureBatch, GroupPlan
from .splitter import plan_groups


def build_plan(batch: CaptureBatch) -> GroupPlan:
    return plan_groups(batch)

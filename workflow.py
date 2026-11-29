"""Compatibility wrapper that re-exports the compiled workflow from backend.py."""
from backend import (
    ReportState,
    final_node,
    new_state,
    researcher_node,
    reviewer_node,
    workflow,
    writer_node,
)

__all__ = [
    "ReportState",
    "final_node",
    "new_state",
    "researcher_node",
    "reviewer_node",
    "workflow",
    "writer_node",
]
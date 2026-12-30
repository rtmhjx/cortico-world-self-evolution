---
worldId: delegation-peer
title: Peer Delegation & Handoff
---
## When to Use
A dispatch, steer, cancellation or peer report.

## Anti-Patterns
- A late report can refer to a previous assignment.
- A timeout leaves delivery unknown.

## Pre-Flight Checks
- Task ID, assignment revision, epoch, hop and next report sequence in the event.

## Golden Recipe
`progress` with `awaitingAsync=true` suspends idle reminders while a background task runs. Replaying the same report with the same sequence is idempotent after commit.

## Exit Rule
`done` is the worker's statement. `accepted` confirms receipt. Artifact checks cover local existence and size.

## Error Hints
- `STALE_EPOCH`: The assignment changed.
- `CALLBACK_TIMEOUT`: The receiver may already have recorded that report.

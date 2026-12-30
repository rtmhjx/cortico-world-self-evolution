---
worldId: intentions-and-state
title: Optimistic-Lock State & Intentions
---
## When to Use
Intention edits with optimistic concurrency.

## Anti-Patterns
- Two writers sharing a revision can conflict.
- Guessing a revision can discard a newer intention.

## Pre-Flight Checks
- Current intention ID, state and revision.

## Golden Recipe
An update based on the observed `expectedRevision` lets the store detect concurrent edits. A fresh read on conflict shows whether the requested change is still needed.

## Exit Rule
Committed state and revision identify the version that actually changed.

## Error Hints
- `REVISION_CONFLICT`: Another write changed the base revision.

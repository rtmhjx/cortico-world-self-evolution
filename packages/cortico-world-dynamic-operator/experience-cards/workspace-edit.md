---
worldId: workspace-edit
title: Anchored File Edit & Syntax
---
## When to Use
Changes to existing host files.

## Anti-Patterns
- A line hash from an old revision may refer to different text.
- Overlapping edits in one batch conflict.

## Pre-Flight Checks
- File version and the affected ranges.

## Golden Recipe
`workspace_edit` accepts a unique `old` string or an `at` anchor such as `12:a3+` for insertion after line 12.

## Exit Rule
A successful write may still include syntax diagnostics. A fresh read can verify the result.

## Error Hints
- `WORKSPACE_CONFLICT`: The on-disk version changed.
- `WORKSPACE_TRANSPORT_RESYNCED`: The transport recovered from a broken frame.

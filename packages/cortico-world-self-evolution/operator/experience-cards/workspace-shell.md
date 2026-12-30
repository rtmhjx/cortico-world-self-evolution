---
worldId: workspace-shell
title: Workspace Shell & Jobs
---
## When to Use
Long commands and background jobs.

## Anti-Patterns
- An empty tail may reflect buffering.
- A background step leaves later steps unscheduled.

## Pre-Flight Checks
- Job ID, wait limit, process exit code and log path.

## Golden Recipe
`workspace_job` with `action="wait"` and a job ID waits for exit or an optional `until` match. A log range can recover truncated text without rerunning the command.

## Exit Rule
A matching line and a completed process are different events. Exit 0 describes the process.

## Error Hints
- `WORKSPACE_JOB_NOT_FOUND`: The job list shows the current host's IDs.

---
worldId: ops-verification
title: Ops Cold Backup & Verify
---
## When to Use
Host configuration changes, package updates and rollback.

## Anti-Patterns
- A successful command can update a different instance.
- A backup from an earlier deployment may overwrite newer edits.

## Pre-Flight Checks
- Intended instance, deployed version, ownership and prior state.

## Golden Recipe
A baseline and a reversible change support comparison. Read-back, tests, or a separate smoke run can show whether the active process picked it up.

## Exit Rule
Build, install, activation and observable behavior are distinct facts.

## Error Hints
- `VERIFY_DRIFT`: The observed state differs from the intended result.

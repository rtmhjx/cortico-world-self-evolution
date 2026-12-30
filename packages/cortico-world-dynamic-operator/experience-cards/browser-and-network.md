---
worldId: browser-and-network
title: Isolated Browser & Net Probes
---
## When to Use
A browser or HTTP task on an authorized target.

## Anti-Patterns
- Screen coordinates can drift after a layout change.
- A submitted form can succeed even when the client times out.

## Pre-Flight Checks
- Intended profile, page identity and available controls.

## Golden Recipe
Page text, accessibility roles or a screenshot can identify the current control. A changed page or receipt can confirm the effect before a retry.

## Exit Rule
A session created for this task has a different lifecycle from a user's open browser.

## Error Hints
- `ERR_WORLD_START_TIMEOUT`: The configured browser may be unavailable.

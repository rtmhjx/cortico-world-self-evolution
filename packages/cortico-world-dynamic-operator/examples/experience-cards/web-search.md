---
worldId: web-search
title: Web Search & Compact Reader
---
## When to Use
Looking up documentation, web pages or citations.

## Anti-Patterns
- A truncated excerpt can omit context.
- The same query may return cached results.

## Pre-Flight Checks
- Available modes, result limit and pagination fields in the mounted signature.

## Golden Recipe
`world_operator({"action":"exec","id":"web-search","tool":"search_web","args":{"query":"node test runner esm","limit":5}})`

## Exit Rule
exec releases its own reference. A separate mount keeps its reference until unmount or expiry.

## Error Hints
- ERR_WORLD_NOT_MOUNTED: call needs an active mount. exec acquires its own reference.
- ERR_SUBPROCESS_ERROR: The child did not return a usable result.

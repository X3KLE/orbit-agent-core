# Changelog

## 0.1.0

First public release.

- `AgentRuntime`: streaming agent loop with parallel read-only tool calls, sub-agents (`explore` / `worker`) under a concurrency limit, retry on dropped streams, cost caps and context budgeting.
- `PermissionPolicy`: modes, rules (deny > ask > allow), compound-command-aware allow/deny lists, a built-in dangerous-command list, workspace confinement and protected paths.
- `CheckpointStore`: per-turn, byte-exact snapshots (memory or disk journal) with conflict-aware, atomic undo.
- `FileLocks` / `FileVersions`: per-file leases and mutexes across agents, plus stale-read detection.
- `McpHub`: stdio / HTTP / SSE servers, minimal server environment, lazy tool loading for large server sets.
- Hooks (in-process and shell), built-in file / search / shell / web tools, Claude and OpenAI-compatible adapters.

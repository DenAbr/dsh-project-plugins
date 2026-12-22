---
name: dsh-project-plugins
description: Use when adding, updating, removing, or debugging per-project DSH plugins, project-scoped MCP servers, or .dsh/cordis.patch.yml.
---

# Project plugins

1. Confirm the session project root, not a shell subdirectory. If it is ambiguous, ask. The OS home directory (`~/.dsh/cordis.patch.yml`), `$DSH_HOME`, and `$DSH_HOME/profiles/*` are global Harness patches and are ignored as project patches (even through symlinks) to prevent recursion. A shared non-home `.dsh` folder or `cordis.patch.yml` may be symlinked across multiple projects; each project keeps its own `workspace.root`, its own pooled runtime, and an independent trust decision, while `./...` modules resolve beside the target patch file. For profile-wide MCP direct the user to Settings → Plugin configuration → MCP server configuration instead. Do not edit the managed profile block.
2. Read `<root>/.dsh/cordis.patch.yml` if present. It is an array, not a profile. Preserve unrelated rows and comments. For a new file start with the example below, or `[]` for no entries. Replace an existing `[]` rather than appending to it. Never decide trust for the user. The Web owner reviews the root and code at session start. Allow and deny persist in `trustedRoots` and `untrustedRoots` under the `project-plugins` profile entry; skip does not. Trusted plugins execute with Host authority.
3. Use a unique `id` per insertion. Entries default to `scope: workspace`: one shared plugin / MCP client instance per project root serves all sessions and subagents in that workspace (retained across brief session closes via `idleTtlMs`), so both `stdio` MCP servers (including ones holding exclusive DB/index/port locks) and `streamable-http` MCP endpoints work natively without per-tab process duplication. Do not guess ports, copy credentials, install packages or edit MCP JSON. Choose a `serverName` distinct from inherited MCP servers. Example (`streamable-http` or `stdio`):

```yaml
- insert:
    - id: project-docs
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: project-docs
        transport: streamable-http
        url: http://127.0.0.1:4117/mcp/docs
```

For a normal agent plugin verify its exported Cordis entry and configuration against its documentation. Use `name: ./plugins/tool.mjs` for `<root>/.dsh/plugins/tool.mjs`, or an available package resolvable by `dsh-project-plugins`. Use agent-scoped registrations (`tools`, `mcpResources`, `systemPrompt`, `skills`, `commands` and scoped events), not Host services or global mutations. Add `scope: session` only when a stateful plugin genuinely requires a separate instance per Agent session.

4. To update an earlier local insertion edit it or append `- id: project-docs` with `config:` (full replacement), `disabled: true`, or `scope: session` indented beneath it. To remove an entry also remove later patches targeting it. Keep `id`, `name`, and `scope` literal. No preset/Host targets, groups, include or Loader metadata.

Use `!!js workspace.root` for the canonical session project directory, not `process.cwd()` (Host directory). Only trusted projects evaluate `!!js`, in `disabled` and recursively in enabled `config` values. Expressions run with Host privileges, not in a sandbox. Review them as code. Example fragment for a `stdio` entry (HTTP has no `cwd`):

```yaml
config:
  transport: stdio
  serverName: project-index
  command: node
  cwd: !!js workspace.root
  args:
    - !!js workspace.root + '/tools/server.js'
```

5. Check every ID and reference, YAML indentation and paths. Summarize the diff without credentials. Verify in a **new** session in this project, then check absence in a different project. When `.dsh/cordis.patch.yml` changes, opening a new session disposes the previous pooled workspace runtime before starting the updated one; in `background` (default) and `lazy` startup modes, new sessions open immediately and the first turn waits if warmup is still finishing. If tools are absent, check exact trusted root, active `dsh-project-plugins` bundle, module resolution, endpoint/command and `serverName` collision. Distinguish files edited from actual runtime verification.

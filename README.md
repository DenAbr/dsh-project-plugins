# dsh-project-plugins

Attach MCP servers and DSH plugins to individual projects via `<project>/.dsh/cordis.patch.yml` without cluttering global settings or other workspaces. Requires DeepSeek Harness `^0.3.0-rc.4`.

Includes the `dsh-project-plugins` skill so you can ask the agent directly to add, update, or remove project MCP servers and plugins.

## Install

```bash
npx @deepseek-ai/dsh plugin --profile web add dsh-project-plugins
```

## Usage

Create `.dsh/cordis.patch.yml` in your project root:

```yaml
- insert:
    - id: project-index
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: project-index
        transport: stdio
        command: npx
        args: ['-y', 'some-project-mcp']
        cwd: !!js workspace.root
```

- **Shared per project by default** (`scope: workspace`): one instance of each plugin or MCP server is shared across all chats and subagents in that project. Add `scope: session` to an entry if it needs a separate instance per chat.
- **`!!js workspace.root`** expands to the project root folder.
- **Local plugins** (`name: ./tool.mjs`) resolve relative to `.dsh/`.
- Only exact project roots are matched (opening a subfolder does not search upward, and child folders are not auto-trusted). You can symlink a shared `.dsh` folder across multiple projects; trust and running instances stay separate per project.

## Trust

Opening a chat in a new project with `.dsh/cordis.patch.yml` prompts for confirmation in the Web UI:

- **Trust and start** — remembers the folder in `trustedRoots`.
- **Do not trust** — remembers it in `untrustedRoots` and starts without project plugins.
- **Skip once** — starts without project plugins this time without saving a choice.

Project plugins and `!!js` expressions run with full DSH host permissions. Only trust repositories you control, and do not commit API keys or secrets into `.dsh/cordis.patch.yml`.

## Options

```yaml
- id: project-plugins
  config:
    trustedRoots: []
    untrustedRoots: []
    startup: background
    idleTtlMs: 300000
```

- `startup`: `background` (default — warms plugins in the background as soon as a chat opens), `lazy` (starts them on the first message), or `blocking` (waits for startup before opening the chat).
- `idleTtlMs`: how long (`300000` ms = 5 min by default) to keep project plugins running after the last chat in that project closes. Changes to `.dsh/cordis.patch.yml` apply automatically when a new chat opens.

## License

MIT

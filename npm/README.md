# Browser Bridge MCP

An MCP server that lets AI agents (Claude Code, Codex, Cursor, Claude Desktop, VS Code, Windsurf and any other MCP app) drive a real browser:

- **Your own Chrome profile**, already signed in to your accounts. Each session stays in its one profile.
- **A Chrome or Edge window of its own**, with a saved login profile, when no profile is picked.
- **VS Code's integrated browser**, when the Browser Bridge MCP extension runs in the VS Code window for the session's folder.

The tools are `browser_navigate`, `browser_click`, `browser_type`, `browser_press_key`, `browser_eval`, `browser_snapshot`, `browser_screenshot`, `browser_markdown`, `browser_console`, `browser_network`, tabs, downloads and more.

Needs Node.js 22 or newer. Nothing to install ahead: every app below starts it with `npx`.

## 1. Add it to your agent

The command is the same everywhere: `npx -y @malharnd/browser-bridge-mcp`.

**Claude Code**

```bash
claude mcp add browser-bridge-mcp --scope user -- npx -y @malharnd/browser-bridge-mcp
```

**Codex**

```bash
codex mcp add browser-bridge-mcp -- npx -y @malharnd/browser-bridge-mcp
```

**Cursor** (`~/.cursor/mcp.json`), **Claude Desktop** (`claude_desktop_config.json`), **Windsurf** (`~/.codeium/windsurf/mcp_config.json`), **Gemini CLI** (`~/.gemini/settings.json`):

```json
{
  "mcpServers": {
    "browser-bridge-mcp": {
      "command": "npx",
      "args": ["-y", "@malharnd/browser-bridge-mcp"]
    }
  }
}
```

**VS Code** (`.vscode/mcp.json`, or *MCP: Open User Configuration*):

```json
{
  "servers": {
    "browser-bridge-mcp": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@malharnd/browser-bridge-mcp"]
    }
  }
}
```

On Windows, if the app says the server failed to start or closed the connection, start it through `cmd`: `"command": "cmd", "args": ["/c", "npx", "-y", "@malharnd/browser-bridge-mcp"]`, or for Claude Code `claude mcp add browser-bridge-mcp --scope user -- cmd /c npx -y @malharnd/browser-bridge-mcp`.

With only this, the agent gets a Chrome or Edge window of its own. To work in your own Chrome profile, go on.

## 2. Work in your own Chrome profile

1. In Chrome (144 or newer), open `chrome://inspect/#remote-debugging` and turn remote debugging on. This works with Google Chrome only, not Edge, Chromium or Brave.
2. Pick the profile. See their names with:

   ```bash
   npx -y @malharnd/browser-bridge-mcp --profiles
   ```

   Then either pin one profile for the app, by setting `BROWSER_MCP_PROFILE` in the server's environment:

   ```bash
   claude mcp add browser-bridge-mcp --scope user --env BROWSER_MCP_PROFILE="Work" -- npx -y @malharnd/browser-bridge-mcp
   ```

   (in a JSON config, add `"env": { "BROWSER_MCP_PROFILE": "Work" }` beside `args`), or let each session pick the profile named after its project folder, so a session in `~/Clients/Acme` works in the profile `Acme`:

   ```bash
   npx -y @malharnd/browser-bridge-mcp --enable-profiles
   ```

3. Keep that profile's Chrome window open with a normal web page in it. The first time, Chrome asks you to **Allow** the connection: click it, then ask the agent again. If the agent asks you to click into the profile's window, do that once; Chrome only lets the bridge look at the window you used last.

You can keep working in other tabs and windows meanwhile. The agent's screenshots, clicks and phone-size tests work on its tabs in the background, and in a window that is covered or minimized, without bringing anything to the front.

The first result of a session says which profile it is working in, and why. The agent sees only the tabs it opens, never yours, and it cannot open `file:` URLs or Chrome's own pages.

## Stopping

```bash
npx -y @malharnd/browser-bridge-mcp --chrome-profiles --stop   # disconnect from your Chrome; Chrome and the tabs stay open
npx -y @malharnd/browser-bridge-mcp --stop                     # stop the bridge's own browser window
```

Both also stop by themselves a minute or so after the last session ends.

## More

`npx -y @malharnd/browser-bridge-mcp --help` lists the options. The full documentation, including the VS Code extension, the HTTP API, routing rules and the trust model, is in the [repository](https://github.com/malharnd/browser-bridge-mcp#readme).

## Privacy

It sends nothing to its author and has no usage tracking. What the tools read goes to the AI app you use it with. See the [privacy policy](https://github.com/malharnd/browser-bridge-mcp/blob/main/PRIVACY.md).

MIT licensed.

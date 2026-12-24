# Browser Bridge MCP

A browser bridge for AI agents over MCP. Agents (Claude Code, Codex, Claude Desktop, Cursor, scripts, curl) drive a real browser through one set of tools, in whichever browser fits:

- **VS Code's integrated browser**, with your session cookies, your localhost dev server and your DevTools.
- **A standalone Chrome or Edge window** that the bridge opens itself, with a saved login profile, for any MCP app without VS Code.
- **Your own Chrome profile for a client**, already signed in to that client's accounts, with each session locked to its profile.

> **Early version (0.1.0).** It is developed and used on Windows. Not tried by hand yet: macOS and Linux, and the newest fixes (screenshot positions, clicking by `nodeId`) in an everyday signed-in Chrome profile or in VS Code's browser; those passed in separate test browsers. It is not on npm or the VS Code Marketplace yet, so install the Claude Code plugin or build it from this repo.

## How it works

```
Claude Code / Codex / Claude Desktop / Cursor / curl / scripts
    │
    │  MCP (stdio), or HTTP for curl and scripts
    ▼
MCP Server ──HTTP over a socket or pipe──▶ one of:
    ├─ VS Code extension ──CDP──▶ VS Code's integrated browser
    ├─ standalone helper ──CDP──▶ its own Chrome or Edge window
    └─ Chrome-profiles helper ──CDP──▶ your own Chrome profile's window
```

Each backend uses the Chrome DevTools Protocol (CDP) for full browser automation: navigation, JavaScript evaluation, clicking, typing, screenshots, DOM access, console and network monitoring. [Routing](#routing) says which backend a session gets.

## Quick start: Claude Code plugin

```text
/plugin install browser-bridge --marketplace malharnd/browser-bridge-mcp
```

Or from a terminal:

```bash
claude plugin marketplace add malharnd/browser-bridge-mcp
claude plugin install browser-bridge@malharnd
```

It needs Node.js 22 or newer, and Chrome or Edge. The [plugin's README](plugin/README.md) has example prompts, setup for your own Chrome profile, and what it runs, stores and sends. For another app, use npm:

## Quick start: any agent, with npm

> **Not on npm yet.** Until it is, do not run the `npx -y @malharnd/browser-bridge-mcp` commands in this README: a package under that name would not be this one. Clone the repo, run `npm ci` and `npm run npm:pack`, and use `npx -y --package <path to the .tgz in build/> browser-bridge-mcp` in their place.

The MCP server will be on npm as `@malharnd/browser-bridge-mcp`. It has no dependencies, needs Node.js 22 or newer, and every app starts it with `npx`, so there is nothing to install ahead and no VS Code needed.

**1. Add it to your agent.** The command is the same everywhere: `npx -y @malharnd/browser-bridge-mcp`.

```bash
# Claude Code
claude mcp add browser-bridge-mcp --scope user -- npx -y @malharnd/browser-bridge-mcp

# Codex
codex mcp add browser-bridge-mcp -- npx -y @malharnd/browser-bridge-mcp
```

Cursor (`~/.cursor/mcp.json`), Claude Desktop (`claude_desktop_config.json`), Windsurf (`~/.codeium/windsurf/mcp_config.json`) and Gemini CLI (`~/.gemini/settings.json`):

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

VS Code (`.vscode/mcp.json`, or *MCP: Open User Configuration*) uses `"servers"` and a `"type"`:

```json
{
  "servers": {
    "browser-bridge-mcp": { "type": "stdio", "command": "npx", "args": ["-y", "@malharnd/browser-bridge-mcp"] }
  }
}
```

On Windows, Claude Code starts `npx` as it is. If another app says the server failed to start or closed the connection, start it through `cmd`: `"command": "cmd", "args": ["/c", "npx", "-y", "@malharnd/browser-bridge-mcp"]`.

With only this, an agent gets a Chrome or Edge window of its own ([details](#use-it-without-vs-code-any-mcp-app)).

**2. Work in your own Chrome profile**, already signed in:

1. In Chrome 144 or newer, open `chrome://inspect/#remote-debugging` and turn remote debugging on.
2. `npx -y @malharnd/browser-bridge-mcp --profiles` lists your profiles' names. Pin one for an app with the `BROWSER_MCP_PROFILE` environment variable:

   ```bash
   claude mcp add browser-bridge-mcp --scope user --env BROWSER_MCP_PROFILE="Work" -- npx -y @malharnd/browser-bridge-mcp
   ```

   (in a JSON config: `"env": { "BROWSER_MCP_PROFILE": "Work" }` beside `args`), or run `npx -y @malharnd/browser-bridge-mcp --enable-profiles` once, so that each session works in the profile named after its project folder.
3. Keep that profile's window open with a normal web page in it, and click **Allow** when Chrome asks the first time.

[Use your own Chrome profiles](#use-your-own-chrome-profiles) has the details. `npx -y @malharnd/browser-bridge-mcp --help` lists the options, and `--chrome-profiles --stop` disconnects from your Chrome.

## VS Code extension

1. Install the extension from a `.vsix`. Either download a build from the repo's [Releases](https://github.com/malharnd/browser-bridge-mcp/releases):
   ```bash
   gh release download <tag> -R malharnd/browser-bridge-mcp -p "*.vsix"
   code --install-extension browser-bridge-mcp-<version>.vsix --force
   ```
   or build one from source:
   ```bash
   git clone https://github.com/malharnd/browser-bridge-mcp.git
   cd browser-bridge-mcp
   npm ci
   npm run vsix
   code --install-extension browser-bridge-mcp-<version>.vsix --force
   ```
   The `.vsix` holds the extension, the MCP server and the standalone helper. Needs VS Code 1.112 or newer, and Node.js on your PATH for the MCP server.
2. The bridge starts automatically. Agents reach it over a unix socket under `~/.browser-bridge-mcp/sockets/` on macOS and Linux, or a named pipe (`\\.\pipe\browser-bridge-mcp-<id>`) on Windows. Set `browserBridgeMcp.transport` to `tcp` to use a `127.0.0.1` port from 3788 upward instead.
3. For Claude Code: each time the bridge starts, the extension copies the MCP server to `~/.browser-bridge-mcp/` and adds a `browser-bridge-mcp` entry to `~/.claude.json` if there is none yet
4. For Codex: if the Codex CLI is available, the MCP server is added to the Codex configuration
5. If `node` is not on your MCP client's PATH (for example with nvm, asdf or a conda env), use the absolute path of the Node binary instead:
   - Claude Code and Codex: change `command` of the `browser-bridge-mcp` entry in their config. The extension does not overwrite an existing entry.
   - MCP clients inside VS Code: set `browserBridgeMcp.nodePath` in your user settings (a workspace value is ignored).
6. The browser launches lazily on the first request — no browser tab until you need one

### Usage with Claude Code

The MCP tools are available immediately. Ask Claude Code to use them by name:

```
use browser_navigate to open http://localhost:3000
```

Or reference the MCP server:

```
use the browser-bridge-mcp to open my app
```

The MCP server ships an `instructions` field that conformant clients surface to the model automatically. If your agent still picks the wrong tool (e.g. shells out to `open` instead of using `browser_navigate`), add a short hint to your project's `CLAUDE.md`:

```
For browser automation, use the browser-bridge-mcp MCP tools (browser_navigate, browser_screenshot, etc.) — never shell out to `open`/`xdg-open`/`start`.
```

### Usage with Codex

Restart a running Codex CLI session after the extension starts. Codex reads MCP servers when a session starts.

Run `codex mcp list` to make sure that `browser-bridge-mcp` is present. Then ask Codex to use `browser_navigate`.

If the extension cannot find the Codex CLI, add the server yourself:

```bash
codex mcp add browser-bridge-mcp -- node ~/.browser-bridge-mcp/mcp-server.mjs
```

On Windows, run this command in PowerShell:

```powershell
codex mcp add browser-bridge-mcp -- node "$HOME\.browser-bridge-mcp\mcp-server.mjs"
```

The extension leaves an existing Codex entry with this name unchanged.

### Usage with curl

On macOS and Linux the bridge listens on a unix socket by default (see [Limitations and trust model](#limitations-and-trust-model) for why):

```bash
curl --unix-socket ~/.browser-bridge-mcp/sockets/<id>.sock \
  -X POST http://localhost/navigate \
  -H 'Content-Type: application/json' \
  -d '{"url":"http://localhost:3000"}'
```

The exact socket path is in `~/.browser-bridge-mcp/instances/<hash>.json`. On Windows the bridge uses a named pipe, which curl cannot reach: set `browserBridgeMcp.transport` to `"tcp"` and use `http://127.0.0.1:3788` (the port is in the same instance file). That works on every OS.

See [HTTP API](#http-api) below for the full endpoint list.

## Use it without VS Code (any MCP app)

The same MCP tools work in apps that have no VS Code window, such as Claude Desktop, Cursor, Codex and Claude Code in a plain terminal. When no matching VS Code window is found, the MCP server starts a small background helper. The helper opens its own Chrome or Edge window, one window per app. More exactly, one window per MCP server process: an app that starts a server per conversation, as Claude Code does, gets a window per conversation.

The [Quick start](#quick-start-any-agent-with-npm) adds it with `npx`. To run your own build of the repo instead, build it once:

```bash
npm ci && npm run compile
```

Then point your app at `<repo>/dist/mcp-server.mjs`, where `<repo>` is the folder you cloned. Use this file, not the copy under `~/.browser-bridge-mcp/`: the VS Code extension rewrites that copy on every start, so it changes whenever the installed extension does. The helper (`dist/helper.mjs`) must sit beside the server file, which it does in the repo's `dist/`.

**Claude Desktop** (`claude_desktop_config.json`) and **Cursor** (`~/.cursor/mcp.json`) use the same entry:

```json
{
  "mcpServers": {
    "browser-bridge-mcp": {
      "command": "node",
      "args": ["/path/to/repo/dist/mcp-server.mjs"]
    }
  }
}
```

On Windows, use forward slashes or escaped backslashes in JSON:

```json
{
  "mcpServers": {
    "browser-bridge-mcp": {
      "command": "node",
      "args": ["C:/Users/you/repo/dist/mcp-server.mjs"]
    }
  }
}
```

(`"C:\\Users\\you\\repo\\dist\\mcp-server.mjs"` works too.)

**Codex** (`~/.codex/config.toml`):

```toml
[mcp_servers.browser-bridge-mcp]
command = "node"
args = ["/path/to/repo/dist/mcp-server.mjs"]
```

On Windows, use a TOML literal string, so backslashes stay as they are: `args = ['C:\Users\you\repo\dist\mcp-server.mjs']`.

**Claude Code**:

```bash
claude mcp add browser-bridge-mcp -- node "/path/to/repo/dist/mcp-server.mjs"
```

If the VS Code extension has already added a `browser-bridge-mcp` entry to `~/.claude.json` (or to Codex's `config.toml`), edit that entry to the same command instead of adding a second one. The extension never overwrites an existing entry, so your edit stays. A second entry under another name would give the agent two identical sets of browser tools. Restart the app, or a running Codex or Claude Code session, after changing its config.

### Routing

A session gets the first of these that applies:

1. Your own Chrome profile, when the session maps to one (see [Use your own Chrome profiles](#use-your-own-chrome-profiles)).
2. VS Code's integrated browser, in the window whose extension started the MCP server, or else the window whose workspace contains the app's working directory.
3. The standalone Chrome or Edge window.

`BROWSER_MCP_MODE` forces a backend instead, and an endpoint pinned with `BROWSER_BRIDGE_SOCKET` / `BROWSER_BRIDGE_PORT` wins over all of these (see [Overrides](#overrides)). A session sticks to the backend of its first successful call other than `browser_status`. `browser_status` reports which one it is in `backend`.

With `BROWSER_MCP_MODE=vscode`, a session that no VS Code window matches goes to the most recently started VS Code window instead of the standalone one.

When the standalone browser is used while VS Code is around, results from `browser_navigate`, `browser_tab_open` and `browser_status` carry a `Bridge note:` that says why: no window matches the working directory, `BROWSER_MCP_MODE` is set, the session is already on the standalone browser, or the session runs inside VS Code but no window has the bridge running yet (it may still be starting, or be stopped or failed).

### Signing in

Sign in once in the standalone window. Logins persist in the profile at `~/.browser-bridge-mcp/profile`.

### Overrides

- `BROWSER_MCP_MODE`: `standalone` or `vscode`. Forces the backend instead of routing. Other values are ignored. An endpoint pinned with `BROWSER_BRIDGE_SOCKET` / `BROWSER_BRIDGE_PORT` still wins over it, and the extension sets such a pin for MCP clients that run inside VS Code.
- `BROWSER_MCP_EXECUTABLE`: path of the browser to launch. Without it the helper looks for Chrome, then Edge, then Chromium (Linux and macOS), in the standard install folders (on macOS also `~/Applications`). If none is found, the call fails with a message that names this variable. On Ubuntu, the snap Chromium probably cannot use the profile folder, because snap confinement blocks hidden folders in your home: install Google Chrome, or set this variable to a browser that is not a snap.
- `~/.browser-bridge-mcp/config.json`: optional. Keys, with the same meaning as the VS Code settings of the same names:
  - `allowAllExistingTabs` (default `false`)
  - `tabIndicator` (`off`, `marker` or `number`; default `number`)
  - `tabIndicatorMarker` (default `●`)

  The environment variable `BROWSER_MCP_ALLOW_ALL_EXISTING_TABS` (`1` or `0`) wins over the file. The helper reads the file only when it starts, so after editing it, stop the helper (see below); the next browser call starts it again.

### Stopping, logs and downloads

- `npx -y @malharnd/browser-bridge-mcp --stop` stops the helper and closes its browser. With a repo build, `node "<repo>/dist/mcp-server.mjs" --stop`, or `npm run helper:stop` from the repo folder, does the same. The helper never closes the window on its own while you use it. Once you have closed the browser and no app whose MCP server has used the helper is still running, it exits after about a minute (60 to 90 seconds).
- After rebuilding the repo (`git pull && npm run compile`), stop the helper. A helper that is already running keeps running the old build until it exits; `browser_status` reports its `helperVersion`, with a `helperWarning` when it differs from the MCP server's version.
- Logs are in `~/.browser-bridge-mcp/logs/helper.log`.
- Downloads and `browser_markdown` files go under the client's MCP roots. If the client has none, they go under the server's working directory, unless that is your home folder, a filesystem root, a system or application folder (Windows, Program Files, `%APPDATA%`, `%LOCALAPPDATA%`, `/usr`, `/opt`, `/var`, `/Applications`, `~/Library`) or a dot-folder in your home. Desktop apps often start their servers in one of those. Then they go to `~/.browser-bridge-mcp/downloads`, and `browser_download_set` with no path saves into that folder itself.
- The browser's download folder is browser-wide. With several apps connected, the last `browser_download_set` wins for all of them.

### Known limitations

- **Windows job objects.** An MCP host that puts its servers in a Windows job object that kills them when the job closes, and does not let child processes break away, may take the helper and its browser down when the host quits. The next call starts the helper again. The helper is started detached, which keeps it alive in hosts whose job object allows that.
- **Background tabs** (by design). A new tab opens behind, the way Ctrl+click on a link does, so whichever tab is in front of the app's window stays there. Pass `show: true` to `browser_tab_open` or `browser_tab_activate` to bring one to the front. `makeActive` only decides whether it becomes the session's default tab.
- **Downloads from nested frames.** A download started inside a cross-origin iframe (a frame that runs in its own process) still lands in the download folder, but may not appear in `browser_downloads`.

### Security

The helper opens no TCP port. The app reaches it over a unix socket or named pipe, and the helper controls Chrome over a pipe. On Windows the pipe gets a new random name each time the helper starts, so no other user on the machine can take the name first. On macOS and Linux the socket, the log and the helper's state folders are readable only by you. The profile holds your logins and cookies, so treat `~/.browser-bridge-mcp/profile` like any browser profile.

## Use your own Chrome profiles

If you keep one Chrome profile per client, an agent can work in the profile of the client it is working for, already signed in to that client's sites. Its pages open as new tabs in that profile's existing Chrome window. The session is locked to that one profile: it cannot open, list, read or drive a tab in any other profile, and a `tabId` from another profile reads as "not found".

This is separate from the standalone browser above, which has its own fresh profile and cannot reach your real ones. Chrome refuses automation on its default user-data folder, so this uses the switch Chrome offers for it: remote debugging in the running browser, switched on at `chrome://inspect/#remote-debugging` (Chrome 144 or newer; an older Chrome gets a message to update it). It works with branded Google Chrome only (not Edge, Chromium or Brave). It is in daily use on Windows. On every push, CI runs its live tests on macOS against a real Chrome with a test profile; your own profile, the remote-debugging switch and the Allow click have only been tried on Windows. Linux is untested.

### Setting it up

1. In Chrome, open `chrome://inspect/#remote-debugging` and turn remote debugging on. Chrome keeps this switch across restarts as far as we know; if it turns out to be off, the agent's error says to turn it on.
2. Opt in, in `~/.browser-bridge-mcp/config.json`:

   ```json
   {
     "chromeProfiles": {
       "enabled": true,
       "folders": {
         "D:/work/acme-portal": "Acme"
       }
     }
   }
   ```

   `enabled` defaults to `false`. `folders` is optional and maps a project folder (and everything under it) to a Chrome profile name, as shown in Chrome's profile menu. Each key is an absolute path, or starts with `~` for your home folder (`"~/Clients/acme"`); any other key is ignored. The MCP server reads the file on each call, so an edit applies to the next session.

   `npx -y @malharnd/browser-bridge-mcp --enable-profiles` turns `enabled` on for you, keeping the rest of the file, and `--profiles` lists your profiles' names as the bridge reads them.
3. Add the MCP server as in the [Quick start](#quick-start-any-agent-with-npm), or point at a repo build (`<repo>/dist/mcp-server.mjs`). The profile's Chrome window must be open, with a normal web page in it. The first time a session needs a profile, the agent may ask you to click into that window once (see [Finding the profile's window](#finding-the-profiles-window)).

### Which profile a session gets

In this order, first hit wins:

1. `BROWSER_MCP_PROFILE=<profile name>` in the MCP server's environment. It names the profile outright, and suits apps with no project folder, such as Claude Desktop. It works even when `enabled` is not set.
2. A `folders` entry that contains the session's folder. With several, the longest one wins.
3. A profile whose name matches a segment of the session's folder. Names are compared in lower case, letters and digits only, so `acme_energy` matches a profile called `Acme Energy`. Segments are checked from the shallowest down, and only below your home folder, so a folder `~/Clients/Acme Energy/infra/aws` picks Acme Energy even if a profile is called "AWS", and a folder outside your home folder never matches by name. If two profiles have the same normalised name, there is no guess: the call fails and says to add a `folders` entry. Two profiles with exactly the same name are just as ambiguous for `BROWSER_MCP_PROFILE` and `folders`: the call fails and says to rename one of them in Chrome.

The session's folder is the first MCP root when the app sends roots, else the server's working directory. If nothing matches, the session is not a client session and routes as in [Routing](#routing) (a VS Code window, else the standalone browser).

A profile pick must never be silent. The first result of a session says which profile it is working in and why it was picked, and how to correct it:

```
Bridge note: Working in your Chrome profile 'Acme' (tabs open in that window). Picked by folder segment 'acme'. If that is the wrong profile, add a "folders" entry under "chromeProfiles" in ~/.browser-bridge-mcp/config.json.
```

To correct a wrong pick, add a `folders` entry and start a new session. A session never changes profile once it has one; to work in another profile, restart the session.

When a session maps to a profile, the profile wins over a matching VS Code window, because the point is the client's logins. That includes agents that VS Code itself starts (for example Copilot agent mode in the window that has the client's repo open): the window pin the extension gives them yields to the profile. A pin you set yourself with `BROWSER_BRIDGE_SOCKET` / `BROWSER_BRIDGE_PORT` still wins. It never falls back to VS Code's browser or the standalone window: if Chrome is closed, remote debugging is off, the Allow click is pending or the profile's window is not open (or holds no web page: a New Tab page is not enough), the call fails with a message that says what to do. `BROWSER_MCP_MODE=vscode` or `standalone` still forces those backends.

`browser_status` shows `backend: "chrome-profile"`, the `profile` as `{ name, why }`, and `connection`: `connected`, `waiting for Allow`, `remote debugging off`, `Chrome not running`, `not allowed` or `disconnected`.

### The Allow click

The first call connects to Chrome, and Chrome asks you to click Allow. A call waits 10 seconds for it. If you have not clicked yet it fails with "Chrome is asking you to allow the connection: click Allow in Chrome, then ask again." The helper keeps waiting for up to 2 minutes, so clicking Allow and asking again works. While connected, Chrome shows its "being controlled" bar.

After 10 minutes with no request, the helper disconnects, which removes the bar. The next call asks for Allow again. Tabs the agent opened stay open and keep their numbers, and the session can still drive them once it reconnects.

### Finding the profile's window

Chrome does not say which window belongs to which profile, so the helper looks once per Chrome run, with a hidden `chrome://version` tab that has no window and never appears on any tab strip. Chrome opens such a tab only in the profile whose window you used last. So when the agent needs a profile Chrome does not treat as current, the call fails with "Click into the Acme window in Chrome once (open it first if it is closed), then ask again." After that the helper remembers the window until Chrome restarts. It never opens a visible tab to look and close it again, in any profile, and it never looks into an incognito window.

### What it does and does not touch

- The helper never launches, closes or quits Chrome, and never kills a process.
- It never opens a tab just to look at it and close it. The only tabs it closes on its own are its own new tabs that Chrome put somewhere other than asked (see Placement below).
- An agent can open only web pages there (`http`, `https`, `data:`, `blob:`, `about:blank`, `about:srcdoc`, and `view-source:` of an `http` or `https` page). `file:` URLs and Chrome's own pages (`chrome://`, `about:settings` and the like, extension and DevTools pages) are refused, so an agent cannot read local files or open your profile's settings through it.
- It never closes, navigates or reloads one of your tabs on its own. By default an agent sees only agent tabs in its own profile: the ones it opened, the ones other sessions on that profile opened, and tabs their pages opened. It never sees your tabs. With `allowAllExistingTabs` on (in `~/.browser-bridge-mcp/config.json` or `BROWSER_MCP_ALLOW_ALL_EXISTING_TABS`, read when the helper starts), it can also drive your tabs, in its own profile only.
- Agent tabs are numbered like the other backends and stay open when the session ends, so you can look at the result.
- Chrome's Allow dialog is Chrome's own protection and is never worked around. The remote-debugging port Chrome opens is on loopback only, and the helper opens no TCP port of its own (same pipe and socket rules as the standalone helper). Its state is under `~/.browser-bridge-mcp/chrome-profiles/`, log in `~/.browser-bridge-mcp/logs/chrome-profiles.log`.

### Known limitations

- **The profile's window must be open with a normal web page.** Chrome only lets the helper open a tab from inside the profile, so for its first tab it needs one awake `http` or `https` tab there. Later tabs can open from the agent's own. A window that shows only New Tab pages cannot be placed in: the agent asks you to open that profile's window even though it is open. Open any normal web page in it. A closed profile cannot be reached at all.
- **One click per profile per Chrome run.** Chrome lets the helper look only at the window you used last, so a profile you have not used since Chrome started needs one click into its window (see [Finding the profile's window](#finding-the-profiles-window)).
- **Sleeping tabs.** A tab that does not answer within 3 seconds (Memory Saver) is skipped and the next is tried, up to two skipped tabs per call. Then the call asks you to open the profile's window; asking again tries the next tabs.
- **The agent's tabs work whether or not you can see them.** Screenshots, clicks, typing, scrolling, drags and phone emulation work on a tab in the background, in a window covered by other windows, and in a minimized window. Nothing comes to the front: your own tab stays in front, a minimized window stays minimized, and the keyboard focus stays where you have it. Chrome normally stops drawing such tabs, so while an agent is using one of its tabs the helper has Chrome keep drawing it, until a minute after the last call.
- **What the page notices.** While it is kept drawn, the page believes it is visible and focused (`document.visibilityState` is `visible`), and its animations run, which costs some CPU on a busy page. It does not pause as a hidden page would, so a chat or mail page left open there may mark things as read. If Chrome refuses to keep a tab drawn, the older behavior applies: a touch brings a background tab forward (`broughtToFront: true`), and a call that hangs fails after about 8 seconds and says to bring the Chrome window to the front.
- **Your cursor stays where you are typing.** The agent's tabs open behind yours; ask to see one and the agent brings it to the front (`show: true`). Chrome still activates a window when a page in it opens a tab, and shows a tab that a clicked link opened. On Windows the helper notices which tab you were in, from the active window's title, and gives it the keyboard back within a few hundredths of a second. It cannot tell when two open tabs have the same title as the active window, and on macOS and Linux it does not do this: there, a tab opened while you type in another window of the same Chrome can take the cursor.
- **Placement.** A placed tab opens in that window. If Chrome puts the new tab somewhere unexpected (another profile, or reachable from the opening page), the tab is closed and the call fails with "Ask again."

### Stopping

`npx -y @malharnd/browser-bridge-mcp --chrome-profiles --stop`. With a repo build, `node "<repo>/dist/mcp-server.mjs" --chrome-profiles --stop`, or `npm run helper:stop:profiles` from the repo folder. This only disconnects: Chrome stays open and the agent's tabs stay open, numbered. The helper also exits by itself 60 to 90 seconds after the last session ends, which clears Chrome's "being controlled" bar too. After rebuilding the repo, stop it so the next call starts the new build.

To turn remote debugging off again, switch it off at `chrome://inspect/#remote-debugging`.

## MCP tools

All interaction tools accept an optional `tabId` parameter. Omit it to target the active tab — each MCP session (one per agent conversation) has its own active tab, so this never lands on another session's page. The exception is VS Code's debug-session fallback, which has one shared tab; see [Per-session tab isolation](#per-session-tab-isolation).

| Tool | Description |
|------|-------------|
| `browser_navigate` | Navigate to a URL |
| `browser_eval` | Execute JavaScript in the page. Waits 30 s for a promise, or `timeoutMs` (up to 120000). A slower script goes on in the page: the error gives an `evalId`, and `browser_eval` with only that gets the result, without running it twice |
| `browser_click` | Click an element by CSS selector, or by its `nodeId` from `browser_snapshot`, using real mouse input by default (move, press, release — triggers pointer capture and popover light-dismiss). `button: "right"` right-clicks, e.g. to open a context menu. Returns `covered` when another element was on top of the click point. `script: true` restores the old `el.click()` behavior and cannot be combined with `button: "right"`. Under `browser_emulate` with `mobile: true` the click is a touch tap, and `button: "right"` is refused. Pass `x` and `y` instead of a selector to click at a point, which is how to reach a frame from another site (a cross-origin iframe) that selectors cannot; a position in a screenshot is that `x` and `y`. The result says what the click landed on: `at` (the element, such as `iframe#…`), `inside` (the control around it) and `text` (what that control says). |
| `browser_hover` | Move the mouse onto an element (by selector or `nodeId`) or `{x, y}` point with no button pressed, so hover styles, tooltips and hover menus show. Unlike `browser_drag`, it selects no text. Refused under `browser_emulate` `mobile: true`, where there is no hover. |
| `browser_drag` | Drag from one point/element (a selector, `{nodeId}` or `{x, y}`) to another with the mouse button genuinely held down across interpolated intermediate moves — drives pointer-capture-based sliders, sortable lists, resize handles. Under `browser_emulate` with `mobile: true` it drags with touch input; as on a phone, that may scroll the page when the element lacks `touch-action: none`. |
| `browser_type` | Type text into an element by CSS selector or `nodeId`. Adds to the field's text; `clear: true` replaces it. `submit: true` presses Enter afterwards — form fill + submit in one call. Omit `selector` to type into whatever has focus, as a keyboard would: click a field inside a frame from another site at its point, then type with no selector. |
| `browser_press_key` | Press a key (Escape, Enter, arrow keys, F1-F12, or any printable character) via real keyboard input. Optional `selector` or `nodeId` to focus first, `modifiers` for Alt/Control/Meta/Shift. Page listeners see every key; VS Code itself intercepts Escape, F-keys and most Ctrl/Cmd/Alt chords before the browser's native default runs, so Escape does not close a popover or `<dialog>` in the integrated browser (use `browser_eval` with `hidePopover()` / `requestClose()`). |
| `browser_scroll` | Scroll the page or a specific element, and say whether it moved. With `x` and `y` instead, turn the mouse wheel at that point, which scrolls whatever is under it, a frame from another site included (check the result with a screenshot). `modifiers` holds keys during the turn, such as `Control` to zoom a map. |
| `browser_screenshot` | Capture page as PNG, with one image pixel per CSS pixel whatever the page zoom and the display scale, so a position in it can be clicked as it is. `scale: "device"` keeps every pixel of the display instead; the text with the image gives the ratio. `fullPage` for whole-document capture; `waitMs` to delay capture for in-flight CSS transitions. |
| `browser_screenshot_slice` | Capture one viewport-height slice of a long page. For pages exceeding Chromium's single-PNG axis cap (~16k px). Pair with `browser_emulate` first. |
| `browser_emulate` | Override viewport dimensions, DPR, mobile flag, User-Agent, and/or `colorScheme` (prefers-color-scheme). Sticky until `reset:true`. The size is the whole tab's: an app inside an iframe gets only the part its host page gives the frame. Leave `deviceScaleFactor` out to keep the display's own: with any other, Chrome draws a frame from another site at the wrong size, and the result's `note` says so. With `mobile: true`, clicks and drags are touch input, so nothing hovers and a touch held still selects text; the result's `note` says so. |
| `browser_pixel` | Read the on-screen colour at a point or element centre, as numbers — sampled from the composited screenshot, so it works on WebGL canvases where in-page readback returns black. |
| `browser_snapshot` | Get the accessibility tree as a compact pruned projection. Each node's `nodeId` can be passed to click, hover, type, press and drag, until the page loads another document. A `note` names the iframes whose content is left out. Scope with `selector`, filter with `interactiveOnly`, cap with `limit`; `full: true` returns the raw CDP nodes. |
| `browser_dom` | Get the full page HTML |
| `browser_markdown` | Extract page content as markdown (lightweight DOM walker, not Turndown). Pass `outputPath` to write to disk instead of returning the body — workspace-scoped. |
| `browser_console` | Read buffered console output (aggregates across your session's tabs when `tabId` omitted). Uncaught exceptions appear as `type: "exception"` entries. |
| `browser_network` | Read buffered network requests (aggregates across your session's tabs when `tabId` omitted) |
| `browser_network_clear` | Clear the network log |
| `browser_download_set` | Configure where downloads land and bypass the native save dialog. Default: `tmp/downloads` in the VS Code workspace; the other backends use the folder described in [Stopping, logs and downloads](#stopping-logs-and-downloads). See [Headless downloads](#headless-downloads). |
| `browser_downloads` | Read buffered download events (last 50 per tab, aggregates when `tabId` omitted) |
| `browser_url` | Get the current page URL |
| `browser_tab_open` | Open a new browser tab (in VS Code, proposed API only) |
| `browser_tab_close` | Close a tab by id |
| `browser_tab_list` | List the tabs you can drive, with their ids, numbers, URLs, titles, and active flag |
| `browser_tab_activate` | Set the default target tab |
| `browser_status` | Check bridge connection status, including a `capabilities` block reporting what this build supports and a `bridge` block naming the VS Code window being driven |

## HTTP API

All responses follow the format `{ ok: true, data: ... }` or `{ ok: false, error: "..." }`.

All interaction endpoints (navigate, eval, click, type, scroll, screenshot, snapshot, dom, url) accept an optional `tabId` — as a `?tabId=` query param on GET requests or in the JSON body on POST. Omit to target the active tab.

| Method | Endpoint | Body | Description |
|--------|----------|------|-------------|
| GET | `/status` | — | Bridge health + diagnostics (workspace, transport, active tab, buffer sizes, event counts) |
| POST | `/navigate` | `{ url, tabId? }` | Navigate to URL |
| POST | `/eval` | `{ expression, tabId?, timeoutMs? }` | Run JS in page context. When it takes longer than `timeoutMs` (default 30000, up to 120000), the error comes with an `evalId` |
| POST | `/eval/result` | `{ evalId, timeoutMs? }` | The result of such a script, once, to the client that sent it. A script may run for 5 minutes in all |
| POST | `/click` | `{ selector \| nodeId \| x, y, script?, button?, tabId? }` | Click element by CSS selector using real mouse input (move, press, release). `button` is `left` (default) or `right`. Returns `{ clicked, x, y, method, covered, at, inside?, text? }`. `nodeId` comes from `/snapshot`. `script: true` clicks via `el.click()` instead — for zero-size elements or clicking through an overlay on purpose; it cannot right-click. Under `/emulate` with `mobile: true` the click is a touch tap (`method: "touch"`) and `button: "right"` is refused. |
| POST | `/hover` | `{ selector \| nodeId \| x, y, tabId? }` | Move the mouse there with no button pressed (hover styles, tooltips). Refused under touch emulation. |
| POST | `/drag` | `{ from, to, steps?, tabId? }` | Drag with the mouse button held across interpolated moves. `from`/`to` are each a CSS selector, `{nodeId}` or `{x, y}` in CSS px viewport coordinates. `steps` (default 10, 1-100) sets the number of intermediate moves. Returns `{ dragged, from: {x,y}, to: {x,y}, steps }`. Under `/emulate` with `mobile: true` it drags with touch input and adds `method: "touch"`; that may scroll the page when the element lacks `touch-action: none`, as on a phone. |
| POST | `/type` | `{ selector? \| nodeId?, text, clear?, submit?, tabId? }` | Type into element. Adds to the field's text; `clear: true` replaces it. `submit: true` presses Enter after typing. Without either, into whatever has focus. |
| POST | `/press` | `{ key, modifiers?, selector? \| nodeId?, tabId? }` | Press a key via real keyboard input. `key` is a Playwright-style name (Escape, Enter, Tab, Backspace, Delete, ArrowUp/Down/Left/Right, Home, End, PageUp, PageDown, Space, F1-F12) or any single printable character. `modifiers` is an array of `Alt`/`Control`/`Meta`/`Shift`. `selector` or `nodeId` focuses that element first. |
| POST | `/scroll` | `{ deltaX, deltaY, selector? \| x, y, modifiers?, tabId? }` | Scroll page or element; with `x`, `y`, a mouse wheel turn at that point, with `modifiers` (`Alt`, `Control`, `Meta`, `Shift`) held |
| GET | `/screenshot` | `?tabId=X&fullPage=true&waitMs=N&scale=css\|device` | Base64 PNG screenshot, one image pixel per CSS pixel unless `scale=device`. Next to `data`, `image` gives `{ width, height, cssWidth, cssHeight, scale }`, where `scale` is image pixels per CSS pixel. `fullPage=true` captures beyond the viewport. `waitMs` sleeps before capture (handles CSS transitions). |
| GET | `/screenshot-slice` | `?slice=N&tabId=X` | Viewport-height slice plus metadata. `slice` is 0-indexed; negative from end. Omit `slice` for metadata only. |
| GET | `/markdown` | `?selector=S&tabId=X` | Page content as markdown. `selector` defaults to `main` (falls back to `body`). |
| POST | `/emulate` | `{ width?, height?, deviceScaleFactor?, mobile?, userAgent?, colorScheme?, reset?, tabId? }` | Device-metric and/or `colorScheme` (`dark`/`light`/`none`, i.e. prefers-color-scheme) override. `width`/`height` go together but are independent of `colorScheme` — pass either or both. `{reset:true}` clears everything. Response includes `colorSchemeApplied` when `dark` or `light` was passed (`false` plus `colorSchemeError` if it failed), and `zoom` when the browser/window zoom was compensated for. Without `deviceScaleFactor` the display's own is kept, and the response says what the page sees. |
| GET | `/snapshot` | `?selector=S&interactiveOnly=true&limit=N&includeIgnored=true&full=true&tabId=X` | Accessibility tree, pruned and projected: `{ nodes, totalMatched, totalRaw, truncated, note? }`. `full=true` returns the raw CDP nodes. |
| GET | `/dom` | `?tabId=X` | Full page outerHTML |
| GET | `/console` | `?limit=N&level=L&group=G&tabId=X` | Buffered console output (last 200). `level` (`error`, `warning`, `info`, `debug`) keeps that level and worse. `group` merges repeats into the latest, with `count` and `firstTimestamp`: `exact`, `similar` (first lines that differ only in numbers) or `none` (default here; the MCP tool defaults to `exact`). When `tabId` is omitted, aggregates across the caller's tabs (every tab for a caller without `X-Bridge-Client`). |
| GET | `/network` | `?limit=N&filter=x&failed=true&status=S&type=T&method=M&tabId=X` | Buffered network requests (last 200). `failed=true` keeps HTTP 400 and up and requests that got no answer (those have `failed`, Chrome's reason); `status` is a code or a class (`404`, `4xx`). Aggregates like `/console`. |
| POST | `/network/clear` | `?tabId=X` | Clear network log (one tab, or all of the caller's tabs) |
| POST | `/download/set` | `{ path?, behavior?, tabId? }` | Configure download handling. `behavior` ∈ `allow` (default) / `allowAndName` / `deny` / `default`. `path` is required for `allow`/`allowAndName`; pass an absolute path when calling directly, since it is used as given (the MCP layer scopes relative paths). |
| GET | `/downloads` | `?limit=N&tabId=X` | Buffered download events (last 50 per tab). Each entry: `{ guid, url, suggestedFilename, state, totalBytes?, receivedBytes?, downloadPath?, startedAt, updatedAt }`. |
| GET | `/url` | `?tabId=X` | Current page URL |
| GET | `/tabs` | — | List the tabs the caller can drive `[{ tabId, number, url, title, icon, active, state, transport, windowId? }]`. `active` is scoped to the requesting client (see below) when it sends `X-Bridge-Client`. |
| POST | `/tab/open` | `{ url, makeActive?, show?, beside? }` | Open a new tab (in VS Code, proposed API only). It opens behind unless `show: true`; VS Code goes by `makeActive`. Returns `{ tabId, url, title, icon }` |
| POST | `/tab/close/:tabId` | — | Close a tab |
| POST | `/tab/activate/:tabId` | `{ show? }` | Set the active (default) tab; `show: true` also brings it to the front (not in VS Code) |
| POST | `/pixel` | `{ selector?, points?, waitMs?, tabId? }` | Sample on-screen colour(s). `selector` samples that element's centre; `points` are page coordinates in CSS pixels. Returns `{ samples: [{ hex, r, g, b, a, x, y }] }`. |
| POST | `/client/release` | — | Tell the bridge a session (`X-Bridge-Client`) is gone: frees the tabs it owns and its fallback-path lease. The bundled MCP server sends this on exit; direct callers rarely need it. |
| POST | `/shutdown` | — | Standalone helper only: stops the helper and its browser (what `helper.mjs --stop` sends). The VS Code bridge answers 404. |

## Multi-window support and endpoint discovery

Each VS Code window gets its own browser and its own bridge endpoint — a socket or pipe per window, or a port assigned automatically from 3788 upward on the TCP transport.

### How the MCP server finds the right window

When Claude Code calls a browser tool, the MCP server needs to know which VS Code window to talk to. It resolves this automatically:

1. An endpoint pinned with `BROWSER_BRIDGE_SOCKET` / `BROWSER_BRIDGE_PORT` wins (see [Manual override](#manual-override)). A session that maps to a Chrome profile goes there next (see [Routing](#routing)).
2. Each VS Code window is registered at `~/.browser-bridge-mcp/instances/<hash>.json` with its endpoint (socket path, pipe or port), workspace path, and the PID of its extension host. The MCP server reads all instance files and filters out dead processes
3. If a window's extension host is among the parent processes of the MCP server, that window started the session, and it wins
4. Otherwise it matches `process.cwd()` (Claude Code's working directory) against registered workspace paths — deepest match wins
5. If no workspace matches, the session goes to the standalone browser. Only with `BROWSER_MCP_MODE=vscode` does it fall back to the most recently started window instead — and says so, see below

This means:
- the Claude Code extension connects to the browser in the same window where the Claude Code session runs.
- Claude Code run from a VS Code terminal connects to the browser in **that** VS Code window.

When that fallback does the choosing and more than one window is running a bridge, the target is a guess: the agent is driving a browser in a window you may not be looking at. `browser_navigate` and `browser_tab_open` return a `Bridge note:` line in that case, so the agent can tell you where the tab actually opened instead of reporting a bare success. `browser_status` always reports the resolved target:

```json
"bridge": {
  "workspace": "/Users/you/src/other-project",
  "pid": 5176,
  "endpoint": "127.0.0.1:3789",
  "matchedBy": "fallback",
  "cwd": "/Users/you/src/this-project",
  "windowsRunningBridge": 3
}
```

`matchedBy` reflects how the MCP server chose the window:
- `env`: pinned via `BROWSER_BRIDGE_SOCKET` / `BROWSER_BRIDGE_PORT` (see [Manual override](#manual-override))
- `process`: started from that window's extension host
- `cwd`: matched your working directory
- `standalone`: the standalone browser
- `chrome-profile`: your own Chrome profile
- `fallback`: newest window, nothing matched (only with `BROWSER_MCP_MODE=vscode`)
- `default`: no instance registered at all, trying port 3788 (only with `BROWSER_MCP_MODE=vscode`)

If `matchedBy` is `fallback` while several windows run a bridge, the window was a guess. To avoid guessing, either:

- Open the client's working folder in the intended VS Code window, and make sure the bridge is running in that window. Subsequent calls then match by `cwd`.
- Or pin the window (see [Manual override](#manual-override)).

### Manual override

Force a specific endpoint with an environment variable — `BROWSER_BRIDGE_SOCKET` for a socket path, or `BROWSER_BRIDGE_PORT` for a TCP port:

```bash
BROWSER_BRIDGE_PORT=3789 claude
```

### Troubleshooting

If the MCP server connects to the wrong window, ask it where it is: `browser_status` reports `backend`, `bridge.workspace` and `bridge.matchedBy`. `matchedBy: "standalone"` (or `"fallback"` with `BROWSER_MCP_MODE=vscode`) when you expected VS Code's browser means no window is registered for your working directory — the usual cause is that the folder you are working in is not open in any VS Code window (or its bridge failed to start). The raw instance files:

```bash
cat ~/.browser-bridge-mcp/instances/*.json
```

Stale instance files from crashed VS Code windows are cleaned up automatically on the next window startup. You can also delete them manually.

**After installing a new build of the extension**, fully restart any long-lived MCP client (e.g. `/exit` and relaunch Claude Code). The client spawns the MCP server once and keeps that process running, so it keeps the old build until it restarts.

## Enabling worker event capture (proposed API)

By default the bridge launches the integrated browser via a VS Code debug session and talks to it through `vscode-js-debug`'s CDP proxy. Depending on the VS Code version, that proxy may forward only the main page's events — so logs and network requests from web workers and service workers may not reach the `/console` and `/network` buffers.

VS Code ships a **proposed API** (`vscode.window.openBrowserTab`) that bypasses `vscode-js-debug` entirely and gives direct multiplexed access to the CDP stream. On this path, worker and iframe events are captured and tagged with a `target` field.

To enable it, launch VS Code with the proposed API flag:

```bash
code --enable-proposed-api=malharnd.browser-bridge-mcp
```

Or grant it permanently without a flag: Command Palette → **Preferences: Configure Runtime Arguments**, add `"enable-proposed-api": ["malharnd.browser-bridge-mcp"]`, then fully quit and restart VS Code — `argv.json` is read at process start, so *Reload Window* is not enough. Works on stable as well as Insiders.

The extension feature-detects the proposal at startup and uses it if available. Without the flag, the bridge falls back to the debug-session path: one tab, `browser_tab_open` unavailable, your own tabs never attached, and `browser_status` reports `degraded: true`. Setting the flag is optional and safe.

Check which path you're on via the status bar tooltip (`Browser Bridge MCP: Connected (proposed)` vs `(debug-session)`), or `GET /status` → `transport: "browserTab"` vs `"websocket"`.

Caveat: the `browser` proposal is still [tracked upstream](https://github.com/microsoft/vscode/issues/300319) and its shape can change between VS Code releases. The fallback path keeps the extension usable regardless.

## Multi-tab

Multi-tab support requires the proposed API (previous section). When enabled:

- `browser_tab_open("https://example.com")` opens a new tab, returns its `tabId`.
- `browser_tab_list()` shows the tabs you can drive — the `active` flag marks which one receives commands by default, and the `number` field (1, 2, 3…) matches the `(N) ` prefix in each tab's title. Numbers are stable per tab with reuse: close tab 3 and the next new tab gets 3, but tab 4 stays tab 4 for its lifetime.
- Every interaction tool (`browser_navigate`, `browser_eval`, `browser_click`, etc.) accepts an optional `tabId`. Omit it to target the active tab; pass it to target a specific tab.
- `browser_console` and `browser_network` aggregate across your session's own tabs by default (every tab for a caller without `X-Bridge-Client`) — each entry carries the `tabId` of the tab it came from. Pass `tabId` to filter.
- Closing a tab in the VS Code UI is picked up automatically; the bridge untracks it and the `tabId` becomes invalid.

The `(N) ` prefix is auto-applied even to pages without a `<title>` element (about:blank, raw API responses), and it re-applies after navigation. It lasts only as long as the bridge runs — stop it and the next page load is clean.

**A tab is numbered and marked once an agent works in it,** and keeps that number until it closes. Reading a page — a screenshot, a snapshot — claims nothing. Pages you merely have open are never marked, and by default are not driven at all (see [Limitations and trust model](#limitations-and-trust-model)). `browserBridgeMcp.tabIndicator` tunes the marking: `number` (default), `marker` (a fixed symbol via `browserBridgeMcp.tabIndicatorMarker`, no ordering implied), or `off`. The prefix rewrites the page's real `document.title`, so the page can observe it — choose `off` if a page or tool needs the unmodified title.

On the debug-session fallback path, the bridge always exposes exactly one tab (synthetic id `tab-main`) and `browser_tab_open` returns an error pointing to the proposed API.

## Per-session tab isolation

Several Claude Code sessions can talk to the same bridge at once — each spawns its own bundled `mcp-server.ts` process, but they all hit the same HTTP server and tab state. Each of those processes generates a random id at startup and sends it as `X-Bridge-Client` on every request, so the bridge can tell sessions apart:

- **Omitting `tabId` targets *your* session's own active tab**, never another session's. If your session has no tab yet, `browser_navigate` opens one for you (a fresh tab if others already exist and the proposed API is available, same as `browser_tab_open`); other tabId-less calls return an error telling you to navigate or pass a `tabId` instead of silently doing nothing.
- **A tab's owner is whichever session opened it** — via `browser_tab_open`, a tabId-less `browser_navigate`, or the first session to act on a tab nobody has claimed yet. Ownership doesn't change hands while the owner's session runs; when that session ends (`POST /client/release`), its tabs are free to be claimed.
- **Passing an explicit `tabId` still reaches any tab**, including one another session opened — that's how you hand a tab to another session: tell it the tab's number or id.
- Direct HTTP callers (curl, scripts) that don't send `X-Bridge-Client` are treated as one shared caller with a single global active tab. The Chrome-profiles helper refuses them: every caller there must send `X-Bridge-Client`.

**On the debug-session fallback path** (no proposed API — see above) there is only ever one tab, so per-session tabs are impossible. The bridge locks that tab instead: whichever session last drove it holds a lease, refreshed by anything that session does. A controlling call (navigate, eval, click, drag, type, press, scroll, emulate, download config, closing the tab) from a *different* session is refused with an error naming when the current holder was last active; reads (screenshot, snapshot, dom, url, markdown, console, network, pixel) are never blocked. The lease frees up when that session's MCP process exits (it sends `POST /client/release` on shutdown), when the tab closes, or after 5 minutes idle.

## Headless downloads

By default the integrated browser shows a native save dialog when a page initiates a download — fine for a human, fatal for an agent. `browser_download_set` switches the active tab's browser session to a configured directory so the file lands somewhere predictable, no UI blocking. `browser_downloads` exposes the buffered `Browser.downloadWillBegin` / `Browser.downloadProgress` events so the agent knows what filename Chromium picked and when the download is finished.

Typical agent flow:

1. `browser_download_set()` — defaults to `<workspace>/tmp/downloads` in VS Code (the other backends: see [Stopping, logs and downloads](#stopping-logs-and-downloads)) with `behavior:"allow"`. Parent dirs are created.
2. Trigger the download (`browser_click`, `browser_navigate` to a file URL, `browser_eval` of a form submit, …).
3. Poll `browser_downloads` until the matching entry has `state:"completed"`.
4. Read the file from `<downloadPath>/<suggestedFilename>`.
5. Optionally `browser_download_set({ behavior: "default" })` to restore the save dialog when done.

Path scoping mirrors `browser_markdown`'s `outputPath`: relative paths resolve against the open workspace folder (for the standalone and Chrome-profile backends, against the folder described in [Stopping, logs and downloads](#stopping-logs-and-downloads)); absolute paths must live inside it. There is no VS Code setting — the AI calls the tool when it needs the behavior.

Caveats:
- Treat the setting as **browser-wide**, not per tab: the bridge sets it on the tab and, where the browser accepts it, browser-wide too. In a Chrome profile it is limited to that profile.
- With `behavior:"allow"` (default), Chromium silently appends ` (1)`, ` (2)`, … to filenames on collision. CDP doesn't expose the suffix; if the agent cares about exact filenames, clear the folder first or use `behavior:"allowAndName"` (saves under the GUID; rename via the events from `browser_downloads`). `allowAndName` needs the browser-wide call, which VS Code's integrated browser drops: there it acts like `allow`.
- Add `tmp/` to `.gitignore` — downloads are throwaway.

## Limitations and trust model

- By default the bridge listens on a unix socket (macOS, Linux) or named pipe (Windows) — no port to scan. On macOS and Linux the socket and its folder are owner-only, so other local users can't connect. Windows named pipes get no owner-only access list, so another local user could connect to the pipe. If the socket or pipe cannot be created, the default `auto` transport falls back to TCP. On TCP (`browserBridgeMcp.transport: "tcp"`, or that fallback) it binds `127.0.0.1` only, with no authentication — reachable by any local process, same trust model as VS Code's built-in terminals.
- Web pages cannot call the API. A request with an `Origin` header, a `Host` that is not loopback, or a `Sec-Fetch-Site` header other than `none` gets a 403, which also stops a page that reaches the TCP port through DNS rebinding. Local tools such as curl and scripts are unaffected.
- `/eval` runs arbitrary JavaScript in the open page — same trust model as the DevTools console. Don't pass untrusted input.
- **Agents can only drive tabs the bridge opened.** Tabs you open yourself are detached and never reach an agent, so installing this does not expose whatever you already had open in the integrated browser. Set `browserBridgeMcp.allowAllExistingTabs` to `true` when you *do* want an agent to work in your own tabs. Works on every VS Code build. The standalone and Chrome-profile backends use `allowAllExistingTabs` in `~/.browser-bridge-mcp/config.json` instead.
- VS Code's page-sharing toggle does not govern this bridge in either mode. Sharing is Copilot's consent gate for its own tools; the proposed `browser` API exposes no sharing state, so share/unshare is invisible here. Revoke by closing the tab or stopping the bridge.
- On the debug-session path (default, no proposed-API flag): only one tab, web worker and service worker events may not be captured, and the debug toolbar / "(1)" badge appears while the browser is active.
- The browser tab lives in the VS Code editor area. Moving it to a side panel is fine; closing it disconnects CDP.

## Privacy

The bridge sends nothing to its author and has no usage tracking. What the tools read goes to the AI app you use it with. [PRIVACY.md](PRIVACY.md) says what it can see and what it keeps on your computer. Report security problems as [SECURITY.md](SECURITY.md) says.

## Credits

Browser Bridge MCP started from [vscode-integrated-browser-mcp](https://github.com/thimo/vscode-integrated-browser-mcp) by Thimo Jansen, under the MIT license. Its copyright notice is kept in [LICENSE](LICENSE).

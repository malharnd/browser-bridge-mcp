# Browser Bridge

Lets Claude drive a real browser on your computer: open pages, click, type, scroll, take screenshots, and read a page's text, structure, console and network requests. It is made for testing your own web apps and for working on sites you are signed in to.

It uses one of three browsers:

- **A Chrome or Edge window of its own**, with a saved login profile. This is what you get without any setup.
- **Your own Chrome profile**, already signed in to your accounts. You turn this on yourself, and Chrome asks you to allow it.
- **VS Code's integrated browser**, when the Browser Bridge MCP extension runs in the VS Code window for the project.

## Install

Install it from Claude's plugin directory if you found it there, or in Claude Code with:

```text
/plugin install browser-bridge --marketplace malharnd/browser-bridge-mcp
```

Needs Node.js 22 or newer on your PATH, and Chrome or Edge. It works in Claude Code, and in Cowork when the session runs on your computer. If you already added `browser-bridge-mcp` as an MCP server by hand, remove that one, or Claude sees every tool twice.

## Try it

- "Open http://localhost:3000, fill in the sign-up form with test data, submit it, and tell me about any console errors."
- "Take a screenshot of my pricing page at phone size and in dark mode, and list anything that overflows."
- "Open our docs site, go to the changelog, and summarize the last three releases."

## Use your own Chrome profile

1. In Google Chrome 144 or newer, open `chrome://inspect/#remote-debugging` and turn remote debugging on.
2. Put this in `~/.browser-bridge-mcp/config.json`, so that a session in a folder such as `~/Clients/Acme` works in the Chrome profile named `Acme`:

   ```json
   { "chromeProfiles": { "enabled": true } }
   ```

3. Keep that profile's window open with a normal web page in it, and click **Allow** when Chrome asks.

A session stays in its one profile. By default Claude sees only the tabs it opened, not yours, and it cannot open local files or Chrome's own pages there.

## What it runs, stores and sends

- **Runs:** `server/mcp-server.mjs` with Node.js. On first use that starts `server/helper.mjs` in the background, which starts Chrome or Edge, or connects to your Chrome. The helper stops by itself a minute or so after the browser is closed and no session uses it. On Windows, while you use your own Chrome profile, it also runs a small hidden PowerShell process that reads the title of the active window, to give the keyboard back to the tab you were typing in.
- **Looks up on your computer:** which program started it, so that it picks the right VS Code window, and whether its own browser or helper is still running. It asks `ps` on macOS and Linux, and PowerShell or `tasklist` on Windows. It stops only the browser and helper it started. To find your Chrome profiles it reads their names and Chrome's debugging address from Chrome's own files, not your passwords or cookies.
- **Listens:** the helper takes calls from the MCP server through a local socket (a named pipe on Windows), not a network port.
- **Stores:** settings, the window's login profile, logs and downloads, all in `~/.browser-bridge-mcp` on your computer. Logs can hold the addresses of pages it opened.
- **Sends:** nothing to the author, and no usage data. It connects only to the browser on your computer. The browser loads the pages it is told to open, and what the tools read goes to Claude, as part of your conversation.

`server/` is built from the [source](https://github.com/malharnd/browser-bridge-mcp/tree/main/src) and not minified, so you can read it. [Privacy policy](https://github.com/malharnd/browser-bridge-mcp/blob/main/PRIVACY.md).

## Stay safe

Claude acts in the browser as you. On a site where you are signed in, a click can send, buy or delete something, so keep permission prompts on for the tools that change things. A page can also contain text that tries to give Claude instructions. Use a profile that holds only the accounts the work needs.

## Help

- **"node" is not found:** install Node.js 22 or newer and restart the app.
- **Chrome did not connect:** the error says what to do, usually to click **Allow** or to open a normal web page in that profile's window.
- **Anything else:** look in `~/.browser-bridge-mcp/logs`, ask Claude to run `browser_status`, or [open an issue](https://github.com/malharnd/browser-bridge-mcp/issues). Report security problems as [SECURITY.md](https://github.com/malharnd/browser-bridge-mcp/blob/main/SECURITY.md) says.

MIT licensed. Started from [vscode-integrated-browser-mcp](https://github.com/thimo/vscode-integrated-browser-mcp) by Thimo Jansen.

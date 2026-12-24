# Privacy policy

Browser Bridge MCP runs on your computer. Its author collects nothing: there is no account, no usage data and no server that it reports to.

## What it can see

The pages in the tabs it drives, including pages you are signed in to: their text, structure, screenshots, console messages, network requests, and download names. By default those are only the tabs it opened. If you turn on `allowAllExistingTabs`, they include your own tabs in that browser.

On Windows, while you use your own Chrome profile, it also reads the title of the active window, to give the keyboard back to the tab you were typing in. The title is not saved or sent.

To find your Chrome profiles it reads their names and Chrome's debugging address from Chrome's own files. It does not read saved passwords or cookies from them.

To find the VS Code window it belongs to, and to see whether its own browser and helper are still running, it looks at the list of running programs. That list is not saved or sent.

## Where that goes

- **To the AI app you use it with** (Claude, Codex, Cursor or another), as the result of the tool it called. That app and its AI provider handle it under their own privacy policies.
- **To the websites it opens**, as with any browser: they see a normal visit, with your cookies for that site.
- **Nowhere else.** The program connects only to the browser on your computer and to its own helper process.

## What it keeps

Everything is in `~/.browser-bridge-mcp` on your computer:

- `profile`: the logins, cookies and history of the bridge's own browser window. Treat it like any browser profile.
- `logs`: what the helper did, which can include the addresses of pages it opened.
- `downloads`: files it downloaded, unless you chose another folder.
- Settings, and small files that say how to reach the running helper.

Console messages and network requests are held in memory for a short list per tab and are gone when the helper stops. Logs are capped in size. Nothing else is deleted by itself: stop the helper and delete the folder to remove everything.

## Questions

[Open an issue](https://github.com/malharnd/browser-bridge-mcp/issues). Do not put private data in it: issues are public. Changes to this policy are listed in this file's history.

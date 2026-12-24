# Releasing

How to cut a release of `browser-bridge-mcp`.

## Versioning (SemVer)

- **Patch** `0.5.x` — bug fixes, no surface change
- **Minor** `0.x.0` — new MCP tools or HTTP endpoints, new options on existing ones
- **Major** `x.0.0` — breaking changes to the MCP tool surface or HTTP API

### Preview builds

A `.vsix` built for testing before a release is versioned `<next>-prN` — `0.7.0-pr1`, `-pr2`, and so on. It shows up as such in the extensions list, so there is never any doubt which build a window is running. Install it with `code --install-extension <file>.vsix --force`.

Local only. The Marketplace does not accept semver pre-release tags ("We only support `major.minor.patch`"), so `vsce publish` will reject a `-prN` version — which is the point. `release.sh` writes the version it is given, so a preview version in `package.json` never leaks into a real release.

## One-time setup

- A VS Code Marketplace publisher account named `malharnd` (the `publisher` in `package.json`), and its personal access token, stored locally so `vsce publish` can authenticate. See [the vsce docs](https://code.visualstudio.com/api/working-with-extensions/publishing-extension#get-a-personal-access-token).
- `gh` CLI logged in (`gh auth status`).

## Automated release

Write release notes under `## Unreleased` in `CHANGELOG.md` first — the script bails if that section is missing or empty. Lean verbose; explain the *why* of each change, not just the *what*.

Then:

```bash
npm run release -- 0.5.2
```

That single command runs the full flow: pre-flight checks, version bump, CHANGELOG date-stamp, commit, tag, `.vsix` build, marketplace publish, `git push`, GitHub release with the `.vsix` attached.

The script does not pause before publishing, so test the change on a real page before you run it (see the last section).

### Flags

- `--no-marketplace` — skip the marketplace publish step (useful when iterating on a release that's already up)
- `--dry-run` — print every command without executing
- `--clean-install` — run `npm ci` during pre-flight (slower; use after dependency changes)

### Rolling back before push

If the script fails before the push, local state is recoverable:

```bash
git tag -d v0.5.2
git reset --hard HEAD~1
trash browser-bridge-mcp-0.5.2.vsix
```

### Rolling back after push

You can't unpublish from the marketplace (only deprecate). For GitHub:

```bash
gh release delete v0.5.2
git push origin :refs/tags/v0.5.2
git tag -d v0.5.2
```

Don't `git reset` published commits — push a follow-up fix instead.

## Manual flow (reference)

The script just automates this. Useful when the script breaks or you need to do partial work.

```bash
git switch main
git pull --ff-only
npm run check-types
npm run compile
```

1. `package.json` → `"version"` — single source of truth. The MCP server reads this at build time via esbuild's `define` (see `esbuild.js`).
2. `CHANGELOG.md` → `## Unreleased` becomes `## [X.Y.Z] — YYYY-MM-DD`

3. `server.json` → both versions, then `npm run plugin:build`

```bash
git add package.json server.json CHANGELOG.md THIRD-PARTY-NOTICES.txt plugin
git commit -m "Release X.Y.Z"
git tag vX.Y.Z
npx vsce package --out browser-bridge-mcp-X.Y.Z.vsix
```

Smoke test:

```bash
code --install-extension browser-bridge-mcp-X.Y.Z.vsix --force
```

Restart Claude Code (the MCP child process is captured at session start; reloading VS Code or reinstalling the extension doesn't refresh it). Run through the new features end-to-end.

```bash
npm run publish:marketplace -- --packagePath browser-bridge-mcp-X.Y.Z.vsix
git push origin main
git push origin vX.Y.Z

gh release create vX.Y.Z browser-bridge-mcp-X.Y.Z.vsix \
  --title "vX.Y.Z" \
  --notes-file <(awk '/^## \[X\.Y\.Z\]/{flag=1; next} /^## \[/{flag=0} flag' CHANGELOG.md)
```

The `awk` pulls the just-released CHANGELOG section as the release body. Replace `X\.Y\.Z` with the actual version (escaping the dots). The release must include the `.vsix` so users who don't use the marketplace (or want to pin a version) can install it manually.

## npm package and MCP Registry

The MCP server also ships on npm as `@malharnd/browser-bridge-mcp`, which is how agents outside VS Code install it (`npx -y @malharnd/browser-bridge-mcp`). The package is laid out by `scripts/build-npm.mjs` from the root `package.json`, whose version it takes; `server.json` describes it for the [MCP Registry](https://registry.modelcontextprotocol.io) and must carry the same version (`release.sh` bumps both, and the build fails when they differ).

```bash
npm run npm:pack    # build/malharnd-browser-bridge-mcp-X.Y.Z.tgz
npm run test:npm    # installs that tarball in a scratch folder and runs it
```

### First publish (by hand, once)

1. Create the npm account or organization `malharnd`, so the `@malharnd` scope exists, and turn on two-factor authentication.
2. `npm login`, then `npm publish build/malharnd-browser-bridge-mcp-X.Y.Z.tgz --access public`.
3. On npmjs.com, open the package's Settings → Trusted publishing, and add GitHub Actions: user `malharnd`, repository `browser-bridge-mcp`, workflow `publish-npm.yml`. Then set "Publishing access" to require two-factor authentication and disallow tokens.
4. In the GitHub repository, add the variable `NPM_PUBLISH` = `true` (Settings → Secrets and variables → Actions → Variables).

### Every release after that

`release.sh` attaches the `.tgz` to the GitHub release, and publishing that release runs `.github/workflows/publish-npm.yml`. It checks that the tag is `v` + the package.json version, rebuilds, tests and publishes with npm trusted publishing (OIDC): no npm token is stored anywhere. Pre-releases are skipped.

### MCP Registry

After the npm version is out, from the repository folder:

```bash
mcp-publisher login github     # as malharnd; owns the io.github.malharnd/* names
mcp-publisher publish          # reads server.json
```

Install `mcp-publisher` from the registry's [releases](https://github.com/modelcontextprotocol/registry/releases). The registry checks that the npm package's `mcpName` is `io.github.malharnd/browser-bridge-mcp`, which `build-npm.mjs` writes.

## Claude Code plugin

The repository is also a plugin marketplace: `.claude-plugin/marketplace.json` lists the plugin in `plugin/`. Pushing `main` publishes it, so there is nothing to upload. `plugin/server/`, the version in its `plugin.json` and `THIRD-PARTY-NOTICES.txt` are generated and committed. Run `npm run plugin:build` after changing the server, the helper, a dependency or the version; CI fails when they are out of date, and `release.sh` does it for a release.

```bash
npm run test:plugin
claude plugin validate ./plugin --profile directory --strict
```

Users get a new copy only when the version changes.

### Anthropic's plugin directory

Submitted at <https://claude.ai/directory/manage> as a **Plugin bundle**: repository `malharnd/browser-bridge-mcp`, plugin path `plugin`, branch `main`. Once it is listed, the directory checks every new commit on `main` that changes the plugin, so raise the version with each one. The [checklist](https://claude.com/docs/plugins/pre-submission-checklist) says what it checks. Reviewers hold any plugin whose server is a Node.js program, and ours is over the size the validator reads (256 KiB), so expect a person to look at it.

## Verify

- Marketplace listing shows the new version: <https://marketplace.visualstudio.com/items?itemName=malharnd.browser-bridge-mcp>
- GitHub release is "Latest": <https://github.com/malharnd/browser-bridge-mcp/releases>
- npm shows the new version: `npm view @malharnd/browser-bridge-mcp version`

## Troubleshooting

- **`vsce publish` says "Extensions using unallowed proposed API"** — bare `vsce publish` instead of `npm run publish:marketplace`. The script passes the required `--allow-proposed-apis browser` flag.
- **VS Code Extension Development Host doesn't pick up new code** — `Developer: Reload Window`, or restart F5.
- **Claude Code doesn't see new MCP tools** — full Claude Code restart (`/exit` + relaunch). The MCP child process holds the registered tool set in memory; reinstalling the extension on disk doesn't replace an already-running child.
- **Tag already exists locally but you need to recreate it** — `git tag -d vX.Y.Z && git push origin :refs/tags/vX.Y.Z` then re-tag. Don't do this once a release is out — it breaks anyone who downloaded the tag.

## Why runtime testing before a release is non-negotiable

The Chromium and VS Code APIs this extension leans on (`Page.setDeviceMetricsOverride`, `BrowserTab` proposed API, the `vscode-js-debug` CDP proxy, `Page.setDownloadBehavior`) are all moving targets. A diff that compiles and packages cleanly can still be a no-op at runtime if the underlying API changed shape. Treat compile + package as evidence of nothing about runtime behaviour.

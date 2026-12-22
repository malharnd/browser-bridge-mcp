const esbuild = require("esbuild");
const pkg = require("./package.json");

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');
// The Claude Code plugin's copy of the server: only the two files it runs, left
// readable, because people review what a plugin runs. scripts/build-plugin.mjs uses it.
const pluginDir = process.argv.includes('--plugin') ? process.argv[process.argv.indexOf('--plugin') + 1] : undefined;
const outdir = pluginDir ?? 'dist';
const minify = production && !pluginDir;
const sourcemap = !production && !pluginDir;

/**
 * @type {import('esbuild').Plugin}
 */
const esbuildProblemMatcherPlugin = {
	name: 'esbuild-problem-matcher',
	setup(build) {
		build.onStart(() => {
			console.log('[watch] build started');
		});
		build.onEnd((result) => {
			result.errors.forEach(({ text, location }) => {
				console.error(`✘ [ERROR] ${text}`);
				if (location) {
					console.error(`    ${location.file}:${location.line}:${location.column}:`);
				}
			});
			console.log('[watch] build finished');
		});
	},
};

async function main() {
	// Build the VS Code extension (CommonJS, excludes vscode)
	const extCtx = pluginDir ? undefined : await esbuild.context({
		entryPoints: ['src/extension.ts'],
		bundle: true,
		format: 'cjs',
		minify,
		sourcemap,
		sourcesContent: false,
		platform: 'node',
		outfile: 'dist/extension.js',
		external: ['vscode'],
		logLevel: 'silent',
		plugins: [esbuildProblemMatcherPlugin],
	});

	// Build the MCP server (ESM, standalone stdio process)
	const mcpCtx = await esbuild.context({
		entryPoints: ['src/mcp-server.ts'],
		bundle: true,
		format: 'esm',
		minify,
		sourcemap,
		sourcesContent: false,
		platform: 'node',
		outfile: `${outdir}/mcp-server.mjs`,
		banner: { js: '#!/usr/bin/env node' },
		// Inject the version from package.json so we have one source of
		// truth (mcp-server.ts declares __PKG_VERSION__ at the top).
		define: { __PKG_VERSION__: JSON.stringify(pkg.version) },
		logLevel: 'silent',
		plugins: [esbuildProblemMatcherPlugin],
	});

	// Build the standalone browser helper (ESM, background process the MCP
	// server starts when no VS Code window matches). No `external`: it runs
	// without VS Code, so a `vscode` import anywhere it reaches fails the build.
	const helperCtx = await esbuild.context({
		entryPoints: ['src/standalone/helper.ts'],
		bundle: true,
		format: 'esm',
		minify,
		sourcemap,
		sourcesContent: false,
		platform: 'node',
		outfile: `${outdir}/helper.mjs`,
		// express and ws are CommonJS and `require` node built-ins, which an ES
		// module cannot do without a `require` of its own.
		banner: {
			js: [
				'#!/usr/bin/env node',
				"import { createRequire as __helperCreateRequire } from 'module';",
				'const require = __helperCreateRequire(import.meta.url);',
			].join('\n'),
		},
		define: { __PKG_VERSION__: JSON.stringify(pkg.version) },
		logLevel: 'silent',
		plugins: [esbuildProblemMatcherPlugin],
	});

	const contexts = [extCtx, mcpCtx, helperCtx].filter(Boolean);
	if (watch) {
		await Promise.all(contexts.map(ctx => ctx.watch()));
	} else {
		await Promise.all(contexts.map(ctx => ctx.rebuild()));
		await Promise.all(contexts.map(ctx => ctx.dispose()));
	}
}

main().catch(e => {
	console.error(e);
	process.exit(1);
});

import path from 'node:path';
import { TscmClient } from './client.js';

const SKIP_QUERY_RE = /(?:^|&)(?:raw|url|inline|worker|sharedworker)(?:=|$)/;

/**
 * Splits a module ID into its clean file path and raw query string (without `?`).
 * @param {string} id
 * @returns {[string, string]}
 */
function splitId(id) {
	const hashIdx = id.indexOf('#');
	const withoutHash = hashIdx === -1 ? id : id.slice(0, hashIdx);
	const qIdx = withoutHash.indexOf('?');
	if (qIdx === -1) {
		return [withoutHash, ''];
	}
	return [withoutHash.slice(0, qIdx), withoutHash.slice(qIdx + 1)];
}

/**
 * Converts a UTF-8 byte offset in `text` to a 1-based line and 0-based UTF-16 column.
 * @param {string} text
 * @param {number} byteOffset
 * @returns {{ line: number, column: number }}
 */
function byteOffsetToLineCol(text, byteOffset) {
	const prefix = Buffer.from(text, 'utf8').subarray(0, Math.max(0, byteOffset)).toString('utf8');
	let line = 1;
	let column = 0;
	for (let i = 0; i < prefix.length; i++) {
		const ch = prefix.charCodeAt(i);
		if (ch === 13 /* \r */) {
			if (prefix.charCodeAt(i + 1) === 10 /* \n */) {
				i++;
			}
			line++;
			column = 0;
		} else if (ch === 10 /* \n */) {
			line++;
			column = 0;
		} else {
			column++;
		}
	}
	return { line, column };
}

/**
 * Vite / Rolldown plugin for compiling `.tscm` files via a persistent `tscm serve` process.
 *
 * - In Vite dev mode, appends `?lang.ts` during `resolveId` so Vite's built-in `vite:oxc`
 *   transform handles TS -> JS transpilation with full user `oxc`/`tsconfig` config and HMR.
 * - In Vite build and standalone Rolldown, returns `moduleType: 'ts'` directly with clean
 *   module IDs so Rolldown's native Rust transform handles TS -> JS transpilation.
 *
 * @param {{
 *   exec?: [string, ...string[]],
 *   options?: Record<string, unknown>,
 *   compilerOptions?: Record<string, unknown>,
 * }} [pluginOptions]
 */
export function tscmPlugin(pluginOptions = {}) {
	const client = new TscmClient({
		exec: pluginOptions.exec,
		options: pluginOptions.options,
		compilerOptions: pluginOptions.compilerOptions,
	});
	let isServe = false;

	return {
		name: 'tscm',

		configResolved(config) {
			isServe = config.command === 'serve';
			client.setConfigFileName(path.join(config.root, 'tsconfig.json'));
		},

		configureServer(server) {
			server.httpServer?.once('close', () => {
				void client.close();
			});
		},

		resolveId: {
			order: 'pre',
			async handler(source, importer, options) {
				if (!isServe || !source.endsWith('.tscm')) {
					return null;
				}
				const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
				if (!resolved || resolved.external || !resolved.id.endsWith('.tscm')) {
					return resolved;
				}
				return { ...resolved, id: `${resolved.id}?lang.ts` };
			},
		},

		transform: {
			filter: {
				id: /\.tscm(?:\?|$)/,
			},
			order: 'pre',
			async handler(code, id) {
				const [fileName, query] = splitId(id);
				if (!fileName.endsWith('.tscm')) {
					return null;
				}
				if (query && SKIP_QUERY_RE.test(query)) {
					return null;
				}

				const result = await client.transform(fileName, code, {
					sourceMap: true,
					omitMappings: true,
				});

				if (result.diagnostics && result.diagnostics.length > 0) {
					const [first, ...rest] = result.diagnostics;
					for (const diag of rest) {
						const loc = byteOffsetToLineCol(code, diag.start);
						this.warn({
							message: `[tscm ${diag.code}] ${diag.messageText}`,
							id: fileName,
							loc: { file: fileName, ...loc },
						});
					}
					const loc = byteOffsetToLineCol(code, first.start);
					this.error({
						message: `[tscm ${first.code}] ${first.messageText}`,
						id: fileName,
						loc: { file: fileName, ...loc },
					});
				}

				return {
					code: result.text,
					map: result.sourceMap ?? { mappings: '' },
					moduleType: 'ts',
				};
			},
		},

		async closeBundle() {
			if (isServe || !this.meta?.watchMode) {
				await client.close();
			}
		},
	};
}

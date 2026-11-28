import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const HEADER_SEPARATOR = Buffer.from('\r\n\r\n');
const CONTENT_LENGTH_RE = /^Content-Length:\s*(\d+)\s*$/im;

const require = createRequire(import.meta.url);

/**
 * Resolves the default `tscm` content mapper command from `mapper-new/package.json`.
 * @returns {[string, ...string[]]}
 */
function resolveDefaultExec() {
	const pkgPath = require.resolve('mapper-new/package.json');
	const pkgDir = path.dirname(pkgPath);
	const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
	const exec = pkg.typescript?.contentMapper?.exec;
	if (!Array.isArray(exec) || exec.length === 0 || typeof exec[0] !== 'string') {
		throw new Error(`Invalid typescript.contentMapper.exec configuration in ${pkgPath}`);
	}
	const command = path.isAbsolute(exec[0]) ? exec[0] : path.resolve(pkgDir, exec[0]);
	return [command, ...exec.slice(1)];
}

/**
 * Persistent stdio JSON-RPC 2.0 client for the `tscm serve` Go binary.
 * Shares a single child process across all transforms and pipelines concurrent requests.
 */
export class TscmClient {
	/** @type {[string, ...string[]] | undefined} */
	#exec;
	/** @type {string} */
	#projectHandle = 'default';
	/** @type {Record<string, unknown>} */
	#options;
	/** @type {Record<string, unknown>} */
	#compilerOptions;
	/** @type {string} */
	#configFileName;

	/** @type {import('node:child_process').ChildProcessWithoutNullStreams | null} */
	#child = null;
	/** @type {Promise<void> | null} */
	#initPromise = null;
	/** @type {boolean} */
	#closing = false;
	/** @type {number} */
	#nextId = 1;
	/** @type {Buffer} */
	#buffer = Buffer.alloc(0);
	/** @type {Map<number, { resolve: (value: any) => void, reject: (err: Error) => void }>} */
	#pending = new Map();

	/**
	 * @param {{
	 *   exec?: [string, ...string[]],
	 *   configFileName?: string,
	 *   options?: Record<string, unknown>,
	 *   compilerOptions?: Record<string, unknown>,
	 * }} [config]
	 */
	constructor(config = {}) {
		this.#exec = config.exec;
		this.#configFileName = config.configFileName ?? '';
		this.#options = config.options ?? {};
		this.#compilerOptions = config.compilerOptions ?? {};
	}

	/**
	 * @param {string} configFileName
	 */
	setConfigFileName(configFileName) {
		this.#configFileName = configFileName;
	}

	/**
	 * @param {string} fileName
	 * @param {string} content
	 * @param {{ sourceMap?: boolean, omitMappings?: boolean }} [params]
	 * @returns {Promise<{
	 *   text: string,
	 *   extension: string,
	 *   mappings?: unknown[],
	 *   sourceMap?: {
	 *     version: number,
	 *     file?: string,
	 *     sources: string[],
	 *     sourcesContent?: string[],
	 *     names: string[],
	 *     mappings: string,
	 *   },
	 *   diagnostics?: Array<{ code: number, messageText: string, start: number, length: number }>,
	 * }>}
	 */
	async transform(fileName, content, params = {}) {
		await this.#ensureStarted();
		return this.#request('transform', {
			fileName,
			content,
			projectHandle: this.#projectHandle,
			sourceMap: params.sourceMap ?? false,
			omitMappings: params.omitMappings ?? false,
		});
	}

	/**
	 * Gracefully closes the project and shuts down the worker process.
	 */
	async close() {
		const child = this.#child;
		if (!child || this.#closing) {
			return;
		}
		this.#closing = true;

		try {
			if (this.#initPromise) {
				await this.#initPromise.catch(() => {});
				if (this.#child === child) {
					await this.#request('closeProject', { projectHandle: this.#projectHandle }).catch(() => {});
				}
			}
		} finally {
			const exited = new Promise((resolve) => {
				if (child.exitCode !== null || child.signalCode !== null) {
					resolve(undefined);
					return;
				}
				child.once('exit', () => resolve(undefined));
			});

			try {
				child.stdin.end();
			} catch {
				// Ignore errors if stdin is already closed.
			}

			const timer = setTimeout(() => {
				if (child.exitCode === null && child.signalCode === null) {
					child.kill();
				}
			}, 500);
			timer.unref?.();

			await exited;
			clearTimeout(timer);

			if (this.#child === child) {
				this.#resetState(new Error('tscm server closed'));
			}
			this.#closing = false;
		}
	}

	async #ensureStarted() {
		if (this.#initPromise) {
			return this.#initPromise;
		}

		const [command, ...args] = this.#exec ?? resolveDefaultExec();
		const child = spawn(command, args, {
			stdio: ['pipe', 'pipe', 'pipe'],
		});
		child.unref();

		this.#child = child;
		this.#buffer = Buffer.alloc(0);

		child.stdout.on('data', (chunk) => this.#onData(chunk));
		child.stderr.on('data', (chunk) => {
			process.stderr.write(chunk);
		});
		child.on('error', (err) => {
			if (this.#child === child) {
				this.#resetState(err);
			}
		});
		child.on('close', (code, signal) => {
			if (this.#child === child) {
				const reason = signal
					? `tscm server exited with signal ${signal}`
					: `tscm server exited with code ${code}`;
				this.#resetState(new Error(reason));
			}
		});

		const init = (async () => {
			await this.#request('initialize', {
				positionEncodings: ['utf-8'],
			});
			await this.#request('openProject', {
				configFileName: this.#configFileName,
				projectHandle: this.#projectHandle,
				options: this.#options,
				compilerOptions: this.#compilerOptions,
			});
		})().catch((err) => {
			if (this.#child === child) {
				this.#resetState(err);
				child.kill();
			}
			throw err;
		});

		this.#initPromise = init;
		return init;
	}

	/**
	 * @param {string} method
	 * @param {Record<string, unknown>} params
	 * @returns {Promise<any>}
	 */
	#request(method, params) {
		const child = this.#child;
		if (!child || !child.stdin.writable) {
			return Promise.reject(new Error('tscm server is not running'));
		}

		const id = this.#nextId++;
		const payload = Buffer.from(
			JSON.stringify({
				jsonrpc: '2.0',
				id,
				method,
				params,
			}),
			'utf8',
		);
		const header = Buffer.from(`Content-Length: ${payload.length}\r\n\r\n`, 'ascii');

		return new Promise((resolve, reject) => {
			this.#pending.set(id, { resolve, reject });
			child.stdin.write(Buffer.concat([header, payload]), (err) => {
				if (err) {
					this.#pending.delete(id);
					reject(err);
				}
			});
		});
	}

	/**
	 * @param {Buffer} chunk
	 */
	#onData(chunk) {
		this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);

		while (true) {
			const headerEnd = this.#buffer.indexOf(HEADER_SEPARATOR);
			if (headerEnd === -1) {
				return;
			}

			const headerText = this.#buffer.subarray(0, headerEnd).toString('ascii');
			const match = CONTENT_LENGTH_RE.exec(headerText);
			if (!match) {
				this.#resetState(new Error(`Invalid tscm RPC header: ${JSON.stringify(headerText)}`));
				this.#child?.kill();
				return;
			}

			const contentLength = Number.parseInt(match[1], 10);
			const bodyStart = headerEnd + HEADER_SEPARATOR.length;
			const messageEnd = bodyStart + contentLength;
			if (this.#buffer.length < messageEnd) {
				return;
			}

			const body = this.#buffer.subarray(bodyStart, messageEnd).toString('utf8');
			this.#buffer = this.#buffer.subarray(messageEnd);

			let msg;
			try {
				msg = JSON.parse(body);
			} catch (err) {
				this.#resetState(new Error(`Failed to parse tscm RPC message: ${err instanceof Error ? err.message : String(err)}`));
				this.#child?.kill();
				return;
			}

			const pending = this.#pending.get(msg.id);
			if (!pending) {
				continue;
			}
			this.#pending.delete(msg.id);

			if (msg.error) {
				pending.reject(new Error(`tscm RPC error (${msg.error.code}): ${msg.error.message}`));
			} else {
				pending.resolve(msg.result);
			}
		}
	}

	/**
	 * @param {Error} err
	 */
	#resetState(err) {
		this.#child = null;
		this.#initPromise = null;
		this.#buffer = Buffer.alloc(0);
		for (const pending of this.#pending.values()) {
			pending.reject(err);
		}
		this.#pending.clear();
	}
}

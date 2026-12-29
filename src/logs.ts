import {appendFile, chmod, mkdir, readFile, rename, stat} from 'node:fs/promises';
import path from 'node:path';
import {writeFileAtomic} from './deps/host.js';
import {LIMITS, NAME_RE} from './config.js';

/** One part of a pin's log as the pin sends it (PROTOCOL.md, Logs). */
export type LogPart = {id: number; boot: number; n: number; x: string; left: number};

type PinState = {forced?: number; lastId?: number};

const count = (v: unknown, max = Number.MAX_SAFE_INTEGER): number | undefined => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max ? v : undefined);

/** A logs frame from a pin, or undefined when it does not have the protocol's shape. */
export function readPart(msg: Record<string, unknown>): LogPart | undefined {
	const id = count(msg['id']);
	const boot = count(msg['boot']);
	const n = count(msg['n'], 100_000);
	const left = count(msg['left']);
	const x = msg['x'];
	if (id === undefined || boot === undefined || n === undefined || left === undefined || typeof x !== 'string' || x.length > LIMITS.logPartChars) return undefined;
	return {id, boot, n, x, left};
}

// Control characters other than tab and newline never reach the file: a pin's log is shown in a terminal later.
const clean = (s: string): string => s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');

/** Pins' logs in <data>/logs: one file per pin (the older half in <pin>.1.log), and which transfers yena must ask for. */
export class PinLogs {
	readonly dir: string;
	#state: Record<string, PinState> | undefined;
	#queue: Promise<unknown> = Promise.resolve();

	constructor(dataDir: string) {
		this.dir = path.join(dataDir, 'logs');
	}

	file(name: string, older = false): string {
		if (!NAME_RE.test(name)) throw new Error('Bad pin name');
		return path.join(this.dir, older ? `${name}.1.log` : `${name}.log`);
	}

	#serial<T>(fn: () => Promise<T>): Promise<T> {
		const next = this.#queue.then(fn, fn);
		// quiet: only the order matters here; the caller gets the failure
		this.#queue = next.catch(() => undefined);
		return next;
	}

	async #load(): Promise<Record<string, PinState>> {
		if (this.#state) return this.#state;
		try {
			const v = JSON.parse(await readFile(path.join(this.dir, 'state.json'), 'utf8')) as {pins?: Record<string, PinState>};
			this.#state = v.pins && typeof v.pins === 'object' ? v.pins : {};
		} catch {
			this.#state = {};
		}
		return this.#state;
	}

	async #save(): Promise<void> {
		await writeFileAtomic(path.join(this.dir, 'state.json'), `${JSON.stringify({v: 1, pins: this.#state ?? {}}, null, '\t')}\n`);
	}

	/** How many of the next transfers yena asks for whatever the pin holds. */
	async forced(name: string): Promise<number> {
		return this.#serial(async () => (await this.#load())[name]?.forced ?? 0);
	}

	async force(name: string, times: number): Promise<void> {
		await this.#serial(async () => {
			const s = await this.#load();
			s[name] = {...s[name], forced: Math.max(0, Math.min(times, LIMITS.logForceMax))};
			await this.#save();
		});
	}

	/** Whether yena asks a pin that holds `lines` lines for them. */
	async want(name: string, lines: number, push: boolean): Promise<boolean> {
		if (lines <= 0) return false;
		return lines > LIMITS.logLines || push || (await this.forced(name)) > 0;
	}

	/** Appends a part (a part already stored is skipped, so a repeat after a lost connection does no harm); the end of a transfer uses one forced transfer. */
	async store(name: string, part: LogPart): Promise<void> {
		await this.#serial(async () => {
			const s = await this.#load();
			const st = (s[name] ??= {});
			if (st.lastId === undefined || part.id > st.lastId) {
				const text = clean(part.x)
					.split('\n')
					.filter(l => l.length > 0)
					.map(l => `#${part.boot} ${l}\n`)
					.join('');
				await mkdir(this.dir, {recursive: true, mode: 0o700});
				const file = this.file(name);
				const size = await stat(file).then(f => f.size, () => 0);
				if (size > 0 && size + text.length > LIMITS.logFileBytes) await rename(file, this.file(name, true));
				await appendFile(file, text, {mode: 0o600});
				// quiet: it was created with this mode
				await chmod(file, 0o600).catch(() => undefined);
				st.lastId = part.id;
			}
			if (part.left === 0 && st.forced) st.forced--;
			await this.#save();
		});
	}

	/** The last `lines` lines yena holds of a pin's log, oldest first. */
	async tail(name: string, lines: number): Promise<string[]> {
		const read = (f: string): Promise<string[]> => readFile(f, 'utf8').then(t => t.split('\n').filter(l => l.length > 0), () => []);
		let out = await read(this.file(name));
		if (out.length < lines) out = [...(await read(this.file(name, true))), ...out];
		return out.slice(-lines);
	}

	/** A pin paired again or forgotten: its part numbers start over, and nothing is forced. The stored lines stay. */
	async reset(name: string): Promise<void> {
		await this.#serial(async () => {
			const s = await this.#load();
			if (!(name in s)) return;
			delete s[name];
			await this.#save();
		});
	}
}

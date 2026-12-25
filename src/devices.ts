import {chmod, mkdir, readFile, rename, writeFile} from 'node:fs/promises';
import path from 'node:path';
import type {Credentials, Logger} from '../../../src/api.js';
import {ACCOUNT_PREFIX, LIMITS, NAME_RE, PIN_KIND} from './config.js';

// debug: the debug mode the pin last reported; wantDebug: the one yena sends at its connections until the pin reports it.
export type PinMeta = {dev: string; pairedAt: string; lastSeen?: string; fw?: string; debug?: boolean; wantDebug?: boolean};
export type PinInfo = {name: string; meta: PinMeta | undefined};

export class DevicesError extends Error {}

const META_FILE = 'pins.json';
const HEX_KEY = /^[0-9a-f]{64}$/;

const isAccess = (e: unknown): boolean => typeof e === 'object' && e !== null && (e as {code?: unknown}).code === 'CREDENTIAL_ACCESS';

/** Paired pins: each key in the account store (kind pin, account pin-<name>), metadata only in <data>/pins.json. */
export class Devices {
	readonly #creds: Credentials | undefined;
	readonly #file: string;
	readonly #log: Logger;
	#meta: Record<string, PinMeta> | undefined;
	#keys = new Map<string, Buffer>();
	/** The pairing a new one took the place of, by device id: good until the pin comes back with the new key. */
	readonly #replaced = new Map<string, {name: string; key: Buffer}>();

	constructor(creds: Credentials | undefined, dataDir: string, log: Logger) {
		this.#creds = creds;
		this.#file = path.join(dataDir, META_FILE);
		this.#log = log;
	}

	async #guard<T>(fn: (c: Credentials) => Promise<T>): Promise<T> {
		const c = this.#creds;
		if (!c || !c.available()) throw new DevicesError('The account store is not available');
		try {
			return await fn(c);
		} catch (e) {
			if (isAccess(e)) throw new DevicesError('The pin module may not keep pin keys yet: run account grant pin');
			throw e;
		}
	}

	async #load(): Promise<Record<string, PinMeta>> {
		if (this.#meta) return this.#meta;
		try {
			const raw = JSON.parse(await readFile(this.#file, 'utf8')) as {v?: unknown; pins?: unknown};
			const pins = raw.v === 1 && typeof raw.pins === 'object' && raw.pins !== null ? (raw.pins as Record<string, PinMeta>) : {};
			this.#meta = Object.fromEntries(Object.entries(pins).filter(([n, m]) => NAME_RE.test(n) && typeof m?.dev === 'string'));
		} catch (err) {
			// Only a missing or broken file means "no pins": one that could not be read now must not be saved over empty.
			const code = (err as {code?: unknown}).code;
			if (code !== undefined && code !== 'ENOENT') throw new DevicesError('The list of pins could not be read');
			this.#meta = {};
		}
		return this.#meta;
	}

	async #save(): Promise<void> {
		const meta = await this.#load();
		await mkdir(path.dirname(this.#file), {recursive: true, mode: 0o700});
		const tmp = `${this.#file}.${process.pid}.tmp`;
		await writeFile(tmp, `${JSON.stringify({v: 1, pins: meta}, null, '\t')}\n`, {mode: 0o600});
		await rename(tmp, this.#file);
		await chmod(this.#file, 0o600).catch(() => undefined);
	}

	async list(): Promise<PinInfo[]> {
		const meta = await this.#load();
		const accounts = await this.#guard(c => c.list(PIN_KIND));
		return accounts
			.filter(a => a.name.startsWith(ACCOUNT_PREFIX))
			.map(a => {
				const name = a.name.slice(ACCOUNT_PREFIX.length);
				return {name, meta: meta[name]};
			});
	}

	/** The paired pin with this id; throws when its key cannot be read now (that is no reason to call it unknown). */
	async byDevice(dev: string): Promise<{name: string; key: Buffer} | undefined> {
		const old = this.#replaced.get(dev);
		if (old) return old;
		const meta = await this.#load();
		const name = Object.keys(meta).find(n => meta[n]?.dev === dev);
		if (!name) return undefined;
		const cached = this.#keys.get(name);
		if (cached) return {name, key: cached};
		const hex = await this.#guard(c => c.read(`${ACCOUNT_PREFIX}${name}`, 'key')).catch(async e => {
			if (e instanceof DevicesError) throw e;
			if ((await this.list()).some(p => p.name === name)) throw e;
			return undefined;
		});
		if (!hex || !HEX_KEY.test(hex)) return undefined;
		this.#redact(hex);
		const key = Buffer.from(hex, 'hex');
		this.#keys.set(name, key);
		return {name, key};
	}

	#redact(hex: string): void {
		this.#log.addRedactor?.(text => text.split(hex).join('[pin key]'));
	}

	async freeName(wanted: string | undefined): Promise<string> {
		const taken = new Set((await this.list()).map(p => p.name));
		if (taken.size >= LIMITS.pins) throw new DevicesError(`At most ${LIMITS.pins} pins can be paired`);
		if (wanted !== undefined) {
			if (!NAME_RE.test(wanted)) throw new DevicesError('A pin name is a lowercase letter, then letters, digits or "-", at most 24 characters');
			if (taken.has(wanted)) throw new DevicesError(`There is already a pin named "${wanted}"`);
			return wanted;
		}
		for (let i = 1; ; i++) {
			const n = i === 1 ? 'pin' : `pin${i}`;
			if (!taken.has(n)) return n;
		}
	}

	async add(name: string, dev: string, key: Buffer): Promise<void> {
		const hex = key.toString('hex');
		this.#redact(hex);
		await this.#guard(async c => {
			await c.create({name: `${ACCOUNT_PREFIX}${name}`, kind: PIN_KIND});
			await c.write(`${ACCOUNT_PREFIX}${name}`, 'key', hex);
		});
		const meta = await this.#load();
		meta[name] = {dev, pairedAt: new Date().toISOString()};
		this.#keys.set(name, Buffer.from(key));
		await this.#save();
	}

	/** A paired pin gets a new id and key under its name; the old ones open sessions until the pin uses the new ones. */
	async replace(name: string, dev: string, key: Buffer): Promise<void> {
		const meta = await this.#load();
		const before = meta[name];
		const old = before && (await this.byDevice(before.dev).catch(() => undefined));
		const hex = key.toString('hex');
		this.#redact(hex);
		await this.#guard(c => c.write(`${ACCOUNT_PREFIX}${name}`, 'key', hex));
		this.#dropReplaced(name);
		if (before && old) this.#replaced.set(before.dev, old);
		meta[name] = {...before, dev, pairedAt: new Date().toISOString()};
		this.#keys.set(name, Buffer.from(key));
		await this.#save();
	}

	/** A session opened with this id: a pairing it replaced is over. */
	confirmed(name: string, dev: string): void {
		if (!this.#replaced.has(dev)) this.#dropReplaced(name);
	}

	#dropReplaced(name: string): void {
		for (const [dev, old] of this.#replaced) if (old.name === name) this.#replaced.delete(dev);
	}

	async remove(name: string): Promise<boolean> {
		const meta = await this.#load();
		this.#dropReplaced(name);
		const exists = (await this.list()).some(p => p.name === name);
		if (exists) await this.#guard(c => c.remove(`${ACCOUNT_PREFIX}${name}`));
		const had = meta[name] !== undefined;
		delete meta[name];
		this.#keys.delete(name);
		if (had) await this.#save();
		return exists || had;
	}

	/** A pin connected; the debug mode it still has to switch to, if any. */
	async touch(name: string, fw: string | undefined, debug?: boolean): Promise<boolean | undefined> {
		const meta = await this.#load();
		const m = meta[name];
		if (!m) return undefined;
		m.lastSeen = new Date().toISOString();
		if (fw !== undefined) m.fw = fw;
		if (debug !== undefined) m.debug = debug;
		if (m.wantDebug !== undefined && m.wantDebug === debug) delete m.wantDebug;
		await this.#save().catch(err => this.#log.warn('pin metadata not saved', {err}));
		return m.wantDebug;
	}

	/** The debug mode a pin gets at its next connection. */
	async setDebug(name: string, on: boolean): Promise<boolean> {
		const meta = await this.#load();
		const m = meta[name];
		if (!m) return false;
		if (m.debug === on) delete m.wantDebug;
		else m.wantDebug = on;
		await this.#save();
		return true;
	}
}

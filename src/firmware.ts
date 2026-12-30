import {createHash, randomBytes} from 'node:crypto';
import {readFile, rm} from 'node:fs/promises';
import path from 'node:path';
import {writeFileAtomic} from './deps/host.js';
import {LIMITS} from './config.js';
import {RELEASE_KEYS, verifyRelease} from './release-key.js';

export const YENAPIN_REPO = 'https://github.com/hyenayena/yenapin';
const RELEASES = `${YENAPIN_REPO}/releases`;
const TIMEOUT_MS = 60_000;
const VERSION_RE = /^\d+\.\d+\.\d+$/;

export type Firmware = {version: string; size: number; sha256: string; fetchedAt: string};
export type Fetcher = (url: string) => Promise<{ok: boolean; status: number; url?: string; bytes(): Promise<Buffer>}>;

export const defaultFetcher: Fetcher = async url => {
	const r = await fetch(url, {redirect: 'follow', signal: AbortSignal.timeout(TIMEOUT_MS)});
	return {ok: r.ok, status: r.status, url: r.url, bytes: async () => Buffer.from(await r.arrayBuffer())};
};

const cString = (b: Buffer, at: number, len: number): string => {
	const s = b.subarray(at, at + len);
	const end = s.indexOf(0);
	return s.subarray(0, end < 0 ? len : end).toString('latin1');
};

/** Checks an ESP32 app image: the image magic, the app description magic, the project name, and returns its version. */
export function imageVersion(bytes: Buffer): string {
	if (bytes.length < 256 || bytes.length > LIMITS.firmwareBytes) throw new Error('Not a yenapin image: wrong size');
	if (bytes[0] !== 0xe9) throw new Error('Not an ESP32 app image');
	if (bytes.readUInt32LE(32) !== 0xabcd5432) throw new Error('The image has no app description');
	if (cString(bytes, 80, 32) !== 'yenapin') throw new Error('The image is not yenapin firmware');
	const version = cString(bytes, 48, 32);
	if (!VERSION_RE.test(version)) throw new Error('The image version is not x.y.z');
	return version;
}

export const newer = (a: string, b: string): boolean => {
	const pa = a.split('.').map(Number);
	const pb = b.split('.').map(Number);
	for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0);
	return false;
};

/** The firmware yena hands out: one image in <data>/firmware with its manifest, and short-lived download tokens. */
export class FirmwareStore {
	readonly #dir: string;
	readonly #tokens = new Map<string, number>();
	#current: Firmware | undefined;
	#bytes: Buffer | undefined;
	#loaded = false;
	readonly #now: () => number;
	readonly #fetcher: Fetcher;
	readonly #keys: readonly string[];
	#checkedAt = -Infinity;
	#checking: Promise<Firmware | undefined> | undefined;

	constructor(dataDir: string, now: () => number = Date.now, fetcher: Fetcher = defaultFetcher, keys: readonly string[] = RELEASE_KEYS) {
		this.#dir = path.join(dataDir, 'firmware');
		this.#now = now;
		this.#fetcher = fetcher;
		this.#keys = keys;
	}

	/** When the last look at GitHub happened (epoch ms), or undefined before the first. */
	get checkedAt(): number | undefined {
		return Number.isFinite(this.#checkedAt) ? this.#checkedAt : undefined;
	}

	/**
	 * The newest release of yenapin, fetched and checked when it is newer than the one kept. GitHub is asked at most
	 * once per LIMITS.firmwareCheckMs and one look at a time, so pins asking cannot make yena download in a loop;
	 * a failed look keeps the firmware it had.
	 */
	async latest(): Promise<Firmware | undefined> {
		if (this.#checking) return this.#checking;
		if (this.#now() - this.#checkedAt < LIMITS.firmwareCheckMs) return this.current();
		this.#checkedAt = this.#now();
		this.#checking = (async () => {
			const have = await this.current();
			const tag = await this.#latestTag(this.#fetcher);
			const version = tag.slice(1);
			if (have && !newer(version, have.version)) return have;
			return this.fetchRelease(version, this.#fetcher);
		})().finally(() => {
			this.#checking = undefined;
		});
		return this.#checking;
	}

	async #latestTag(fetcher: Fetcher): Promise<string> {
		const r = await fetcher(`${RELEASES}/latest`);
		const m = r.url?.match(/\/releases\/tag\/(v\d+\.\d+\.\d+)$/);
		if (!r.ok || !m) throw new Error('yenapin has no release yet');
		return m[1] as string;
	}

	async current(): Promise<Firmware | undefined> {
		if (this.#loaded) return this.#current;
		this.#loaded = true;
		try {
			const m = JSON.parse(await readFile(path.join(this.#dir, 'firmware.json'), 'utf8')) as Firmware;
			const bytes = await readFile(path.join(this.#dir, 'yenapin.bin'));
			if (createHash('sha256').update(bytes).digest('hex') === m.sha256 && imageVersion(bytes) === m.version) {
				this.#current = m;
				this.#bytes = bytes;
			}
		} catch {
			this.#current = undefined;
		}
		return this.#current;
	}

	async put(bytes: Buffer): Promise<Firmware> {
		const version = imageVersion(bytes);
		const fw: Firmware = {version, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), fetchedAt: new Date(this.#now()).toISOString()};
		await writeFileAtomic(path.join(this.#dir, 'yenapin.bin'), bytes);
		await writeFileAtomic(path.join(this.#dir, 'firmware.json'), `${JSON.stringify(fw, null, '\t')}\n`);
		this.#current = fw;
		this.#bytes = bytes;
		this.#loaded = true;
		this.#tokens.clear();
		return fw;
	}

	async clear(): Promise<void> {
		await rm(this.#dir, {recursive: true, force: true});
		this.#current = undefined;
		this.#bytes = undefined;
		this.#tokens.clear();
	}

	/** A download path for one pin: /pin/fw/<token>, valid 10 minutes. */
	issue(): string {
		for (const [t, exp] of this.#tokens) if (exp < this.#now()) this.#tokens.delete(t);
		const t = randomBytes(16).toString('hex');
		this.#tokens.set(t, this.#now() + LIMITS.firmwareTokenMs);
		return `/pin/fw/${t}`;
	}

	download(token: string | undefined): Buffer | undefined {
		if (!token || !/^[0-9a-f]{32}$/.test(token)) return undefined;
		const exp = this.#tokens.get(token);
		if (exp === undefined || exp < this.#now()) return undefined;
		return this.#bytes;
	}

	/** Downloads a release of yenapin (latest when no version): yenapin.bin checked against the release's signed SHA256SUMS. */
	async fetchRelease(version: string | undefined, fetcher: Fetcher = defaultFetcher): Promise<Firmware> {
		if (version !== undefined && !VERSION_RE.test(version)) throw new Error('A version is x.y.z');
		const tag = version === undefined ? await this.#latestTag(fetcher) : `v${version}`;
		const sums = await fetcher(`${RELEASES}/download/${tag}/SHA256SUMS`);
		if (!sums.ok) throw new Error(sums.status === 404 ? `There is no release ${tag} of yenapin` : `SHA256SUMS: HTTP ${sums.status}`);
		const sig = await fetcher(`${RELEASES}/download/${tag}/SHA256SUMS.sig`);
		if (!sig.ok) throw new Error(sig.status === 404 ? `The release ${tag} of yenapin is not signed; nothing was taken` : `SHA256SUMS.sig: HTTP ${sig.status}`);
		const list = await sums.bytes();
		verifyRelease(list, (await sig.bytes()).toString('utf8'), this.#keys);
		const line = list.toString('utf8').split('\n').find(l => /\s\*?yenapin\.bin$/.test(l.trim()));
		const sum = line?.trim().split(/\s+/)[0];
		if (!sum || !/^[0-9a-f]{64}$/.test(sum)) throw new Error('The release has no hash for yenapin.bin');
		const img = await fetcher(`${RELEASES}/download/${tag}/yenapin.bin`);
		if (!img.ok) throw new Error(`yenapin.bin: HTTP ${img.status}`);
		const bytes = await img.bytes();
		if (createHash('sha256').update(bytes).digest('hex') !== sum) throw new Error('The download does not match SHA256SUMS');
		const inside = imageVersion(bytes);
		if (`v${inside}` !== tag) throw new Error(`The image says ${inside}, the release ${tag}`);
		return this.put(bytes);
	}
}

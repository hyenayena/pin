import {createHash} from 'node:crypto';
import {mkdir, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {writeFileAtomic} from './deps/host.js';

/**
 * Emotions of the pin's eyes: one JSON file each in <data>/emotions (`.yena/pin/emotions` on the host), edited on
 * the /pin/eyes page or by hand. The pin glides between key poses of the open emotion; yenapin's eyes.c reads the
 * same format with the same ranges.
 */

export const POSE = {
	open: [0, 1, 1],
	w: [24, 170, 92],
	h: [16, 190, 104],
	r: [0, 1, 0.9],
	tilt: [-45, 45, 0],
	top: [0, 0.95, 0],
	bottom: [0, 0.95, 0],
	gx: [-1, 1, 0],
	gy: [-1, 1, 0],
	shine: [0, 1, 0.8],
	gap: [60, 260, 150],
	pupil: [0, 0.9, 0.5],
	/* cartoon extras: the pair moves (x, y), one eye bigger (asym), a wink (-1 left, 1 right), the eyes as hearts,
	 * star pupils, X eyes (ko), a tear running down (0→1 over a key span), shaking in pixels */
	y: [-80, 80, 0],
	x: [-80, 80, 0],
	asym: [-1, 1, 0],
	wink: [-1, 1, 0],
	heart: [0, 1, 0],
	star: [0, 1, 0],
	ko: [0, 1, 0],
	tear: [0, 1, 0],
	shake: [0, 12, 0],
	/* shape and head: each eye turned (roll, degrees, mirrored), egg-shaped (taper, + narrower at the top), pupils
	 * taller or flatter (ph, height over width), one upper lid lower than the other (lidasym), cross-eyed (cross, -
	 * wall-eyed), the head turned (yaw: the far eye smaller) or tilted (hroll, degrees), red veins, water on the lower
	 * lid (wet) */
	roll: [-40, 40, 0],
	taper: [-0.6, 0.6, 0],
	ph: [0.3, 2, 1],
	lidasym: [-1, 1, 0],
	cross: [-1, 1, 0],
	yaw: [-1, 1, 0],
	hroll: [-30, 30, 0],
	veins: [0, 1, 0],
	wet: [0, 1, 0],
} as const satisfies Record<string, readonly [number, number, number]>;

export type PoseField = keyof typeof POSE;
export type Key = {t: number; ease: 'smooth' | 'linear'} & Record<PoseField, number>;
export type Anim = {loop: number; keys: Key[]};
/** The first animation is loop/keys (what older firmware reads); `more` holds up to two others. The pin plays them in a
 * random order, one loop at a time. */
export type Emotion = {
	v: 1;
	name: string;
	/** the whites' colour */
	color: string;
	/** a few characters above the eyes ("?", "zZ"), with their colour; none when empty */
	mark: string;
	markcolor: string;
	loop: number;
	blink: [number, number];
	wander: number;
	bounce: number;
	keys: Key[];
	more: Anim[];
};

export const EMOTION_NAME = /^[a-z][a-z0-9-]{0,23}$/;
export const EMOTION_LIMITS = {emotions: 64, keys: 12, anims: 3, mark: 8, fileBytes: 64 * 1024} as const;
/** What the pin's font can show above the eyes. */
const MARK = /^[\x21-\x7e]*$/;
const COLOR = /^#[0-9a-f]{6}$/;

export class EmotionError extends Error {}

const n = (v: unknown, lo: number, hi: number, def: number): number => {
	const x = typeof v === 'number' && Number.isFinite(v) ? v : def;
	return Math.round(Math.min(hi, Math.max(lo, x)) * 1000) / 1000;
};

/** A checked, normalized emotion, or an EmotionError saying what is wrong. */
export function readEmotion(raw: unknown): Emotion {
	if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new EmotionError('An emotion is a JSON object');
	const o = raw as Record<string, unknown>;
	const name = o['name'];
	if (typeof name !== 'string' || !EMOTION_NAME.test(name)) throw new EmotionError('The name is a lowercase letter, then letters, digits or "-", at most 24 characters');
	const color = typeof o['color'] === 'string' ? o['color'].toLowerCase() : '#ffffff';
	if (!COLOR.test(color)) throw new EmotionError('The color is #rrggbb');
	const blink = Array.isArray(o['blink']) ? o['blink'] : [];
	const bmin = n(blink[0], 0, 60, 3);
	const bmax = n(blink[1], bmin, 60, Math.max(bmin, 6));
	const first = readAnim(o, 1);
	const moreIn = o['more'] ?? [];
	if (!Array.isArray(moreIn)) throw new EmotionError('"more" is a list of animations');
	if (moreIn.length > EMOTION_LIMITS.anims - 1) throw new EmotionError(`At most ${EMOTION_LIMITS.anims} animations`);
	const more = moreIn.map((a, i) => {
		if (typeof a !== 'object' || a === null || Array.isArray(a)) throw new EmotionError(`Animation ${i + 2} is not an object`);
		return readAnim(a as Record<string, unknown>, i + 2);
	});
	const mark = typeof o['mark'] === 'string' ? o['mark'] : '';
	if (mark.length > EMOTION_LIMITS.mark || !MARK.test(mark)) throw new EmotionError(`The mark is at most ${EMOTION_LIMITS.mark} printable ASCII characters, no spaces`);
	const markcolor = typeof o['markcolor'] === 'string' ? o['markcolor'].toLowerCase() : '#ffffff';
	if (!COLOR.test(markcolor)) throw new EmotionError('The mark color is #rrggbb');
	return {v: 1, name, color, mark, markcolor, loop: first.loop, blink: [bmin, bmax], wander: n(o['wander'], 0, 1, 0.3), bounce: n(o['bounce'], 0, 1, 0), keys: first.keys, more};
}

/** The emotion as written to a file or sent to the pin: a key leaves out what equals the neutral pose (the reader
 * fills it in again), an empty mark is left out. */
export function compactEmotion(e: Emotion): Record<string, unknown> {
	const anim = (keys: Key[]) =>
		keys.map(k => {
			const o: Record<string, unknown> = {t: k.t};
			if (k.ease !== 'smooth') o['ease'] = k.ease;
			for (const [f, [, , def]] of Object.entries(POSE) as [PoseField, readonly [number, number, number]][]) if (k[f] !== def) o[f] = k[f];
			return o;
		});
	const out: Record<string, unknown> = {v: 1, name: e.name, color: e.color, blink: e.blink, wander: e.wander, bounce: e.bounce};
	if (e.mark) {
		out['mark'] = e.mark;
		out['markcolor'] = e.markcolor;
	}
	out['loop'] = e.loop;
	out['keys'] = anim(e.keys);
	out['more'] = e.more.map(a => ({loop: a.loop, keys: anim(a.keys)}));
	return out;
}

function readAnim(o: Record<string, unknown>, no: number): Anim {
	const at = no > 1 ? ` in animation ${no}` : '';
	const loop = n(o['loop'], 0.2, 60, 4);
	const keysIn = o['keys'];
	if (!Array.isArray(keysIn) || keysIn.length === 0) throw new EmotionError(`An animation has at least one key pose${at}`);
	if (keysIn.length > EMOTION_LIMITS.keys) throw new EmotionError(`At most ${EMOTION_LIMITS.keys} key poses${at}`);
	let last = -1;
	const keys = keysIn.map((k, i) => {
		if (typeof k !== 'object' || k === null) throw new EmotionError(`Key ${i + 1}${at} is not an object`);
		const kr = k as Record<string, unknown>;
		const t = n(kr['t'], 0, loop, 0);
		if (t < last) throw new EmotionError(`Key poses are in time order${at}`);
		last = t;
		const key = {t, ease: kr['ease'] === 'linear' ? 'linear' : 'smooth'} as Key;
		for (const [f, [lo, hi, def]] of Object.entries(POSE) as [PoseField, readonly [number, number, number]][]) key[f] = n(kr[f], lo, hi, def);
		return key;
	});
	return {loop, keys};
}

const BUNDLED = fileURLToPath(new URL('../emotions/', import.meta.url));

/** SHA-256 of examples as earlier versions wrote them: such a file was never edited, so the newer example replaces it. */
const OLD_EXAMPLES = new Set([
	'4edac86a3aefb2d79df07e1660e4437b8784668957ba32027495e746c13b92f9',
	'925ee89edeb1691999f864c3928477c3e5b09026ab76c1253abb72525b39df4d',
	'1dce18a8513cfc5bf64288877e0e6ad556603884f38e11c09c4192940f047452',
	'87aacb207c28018841e7aed9491a9609a9ccff7a56c8819ce0eccd5b0d800768',
	'ecceb093c9e4d6521b1d23034e096ecac6977e11d64bf606a464b4aacbfbb382',
	'd9bdcd62b85b45871058bdfe3f0f9ea3988431c3a26f808ff67acd0419d2e123',
	'16dd2f64e20cfd1cd28579b49b8b01627bf0fc5d0393c71eb6cd75b828796599',
	'71cea200db28895259efe62f8efb86fab15f649281a086c8f1a73ba54435061f',
	'16891cab9d1b9831db75d930d25093a41b579ed1274391b38950076bc8ffc4d0',
	'685cb84a5cbca330ea621047541fea2e5030b6df3f3d51f8438127fd70375274',
	'aa4ec8be4c49415a36c31944b177e67d12c2754e1cedcb805555989c40234217',
	'6b91826bf71c7a09aa1f18040012a424c8f051a70c36c060a04d963fd368b90b',
	'0642c27cc75b0809f33428eff84245b74eca206eafa1d9025e38e73285eb1cd6',
	'f5bf6493e49c0439472ee0543d70a089719eb5ec6e10e32fc9073a83a1d47176',
	'4ad9d4154eeb0ec69830a89c2f9a1aceee526f9c066f2bc92ba8f92d175b7bbb',
	'5888ba6040c1ada9f8ac07eca5a070cfb84ece242f3444f0472a80264452947a',
	'b358985e265092f6edf8b79c7166c7476a3778bf3b82ceaa4bea7701b1fa4ed6',
	'e13322b87d99794dc177ee26a540a972aecdfb7a55f36d9601e9adb9cc8c63d5',
	'bfe79cbb51a6e6afabd102a49b03da012f1205fef4aa2f03b071f755d43c1fb3',
	'bcf165a11cac078bd9344cf7999238d4f2ac7e7045726497464b674275a40e0e',
	'32752eb2a6394bec1ff02479c54c8c6f5a4c36fd2a8f6bb5121e658de07bf7ca',
	'21878dcb291eef62e2ae0cbee0f0b4bb8ed5e52f4f9d2365121c7c437ab250b7',
	'287dff182eca53f5219ed848917cc1b4f521042e80b36c59127dab93ab184879',
	'cfee8ddd97a0bed8d3f9395dea75a5f0f51cbea60b985c7392058a7f760be97c',
	'aadf34ebb3a1d4318812e1e586240d6429daeb3fa5deede1b149237fca6611e3',
	'12035434f0abdc1845a6caec3da206fc631edc844bcc411ba614d4298259c357',
	'a14ebc89b85ccefbfcf899ea65a2a5220d79536b58c8bdb76de636e650a5d289',
	'bf9635cdba2874349cbc9bdc03f1f19fad5c812c77931a14413c864e486ebb57',
	'432b24207ebff801059501b1cea430c80ec0928e2afcc62a88b7f0163bbbad01',
	'7d4e9edae851f4264f20e5b3935852f23eb358eb0b9571c6fa414c66c2078002',
	'1bf815492f3f67d50b43f1bfa90dfc8e35dea280cef7afab77ace6b3f482083d',
	'5304e58de2e5231cd5b6ea7558a9764ab9e80d5075b636d556882c758713fdd7',
	'a45bb25d7406a8ed8c116d4f6efa35465e9b3832dae85cc8d4f40adb7fd5de64',
	'd93d6a145aad4a69df542e1c0a25b162a6fe72f1584482861cf96bafceada1a8',
	'70ff0116ae44cf0422623e6e279ebb19b0883a349f4b9e437551fd3f03bb7b20',
	'0a464f0e37724ff3ac6443cebe618716d86770867fe88e16f473bfc87630331c',
	'7936f9577bdfc0bc32d1445dc3bed17dd97233e251d1174e6bdfedfee79161a1',
	'5e2ed026fd9c65639880421bbe588fa061867b249230b9f8d9804fb067bd6a3a',
	'0446fe753a00fab3298b4776312c2c5c20f3dd206aff5b88e48bd27ff00b1997',
	'073a800b4d69a1812f7385ae97fad8a40b8c00276f79dfae90a25f958dadbfea',
	'19c96013fc7679c09d31b7c5207e9c73da15a18e27c6e2db0a32b3c9afa82270',
]);
/** Examples already offered once, so one the user deleted does not come back. A folder from before this list had
 * these four. */
const SEEDED = '.examples';
/** Examples no longer shipped: removed from the folder while nobody edited them. */
const RETIRED = new Set([
	'bafdf6424ade53214e11e8a13265ca6fe061bbecb77d57c9d6d38b71b99e4431',
	'f5bf6493e49c0439472ee0543d70a089719eb5ec6e10e32fc9073a83a1d47176',
]);
const FIRST_EXAMPLES = ['angry.json', 'calm.json', 'sad.json', 'sleepy.json'];
const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

export class Emotions {
	readonly #dir: string;
	readonly #bundled: string;
	#ready: Promise<void> | undefined;

	constructor(dataDir: string, bundled: string = BUNDLED) {
		this.#dir = path.join(dataDir, 'emotions');
		this.#bundled = bundled;
	}

	/** Where the files are. */
	get dir(): string {
		return this.#dir;
	}

	/** The folder is the user's; each example is added once (a new one arrives with an update, one the user deleted
	 * stays deleted) and one nobody edited is brought up to date. */
	#init(): Promise<void> {
		this.#ready ??= (async () => {
			const existed = await readdir(this.#dir).then(
				() => true,
				() => false,
			);
			await mkdir(this.#dir, {recursive: true, mode: 0o700});
			const seededFile = path.join(this.#dir, SEEDED);
			const seeded = new Set<string>(
				await readFile(seededFile, 'utf8').then(
					t => (JSON.parse(t) as unknown[]).filter((x): x is string => typeof x === 'string'),
					() => (existed ? FIRST_EXAMPLES : []),
				),
			);
			for (const f of await readdir(this.#dir)) {
				if (!f.endsWith('.json')) continue;
				// quiet: a file that cannot be read is left alone
				const now = await readFile(path.join(this.#dir, f)).catch(() => undefined);
				if (now && RETIRED.has(sha256(now))) await rm(path.join(this.#dir, f), {force: true});
			}
			let changed = false;
			for (const f of await readdir(this.#bundled).catch(() => [] as string[])) {
				if (!f.endsWith('.json')) continue;
				const target = path.join(this.#dir, f);
				// quiet: no file yet
				const now = await readFile(target).catch(() => undefined);
				const stale = now !== undefined && OLD_EXAMPLES.has(sha256(now));
				const first = now === undefined && !seeded.has(f);
				if (stale || first) await writeFile(target, await readFile(path.join(this.#bundled, f)), {mode: 0o600});
				if (!seeded.has(f)) {
					seeded.add(f);
					changed = true;
				}
			}
			if (changed) await writeFile(seededFile, `${JSON.stringify([...seeded].sort())}\n`, {mode: 0o600});
		})();
		return this.#ready;
	}

	/** Every emotion that reads; a broken file is skipped (and named in `broken`). */
	async list(): Promise<{emotions: Emotion[]; broken: string[]}> {
		await this.#init();
		const emotions: Emotion[] = [];
		const broken: string[] = [];
		const files = (await readdir(this.#dir)).filter(f => f.endsWith('.json')).sort();
		for (const f of files) {
			try {
				const text = await readFile(path.join(this.#dir, f), 'utf8');
				if (text.length > EMOTION_LIMITS.fileBytes) throw new EmotionError('too large');
				const e = readEmotion(JSON.parse(text));
				if (`${e.name}.json` !== f) throw new EmotionError('the name differs from the file name');
				if (emotions.length < EMOTION_LIMITS.emotions) emotions.push(e);
			} catch {
				broken.push(f);
			}
		}
		return {emotions, broken};
	}

	async save(raw: unknown): Promise<Emotion> {
		const e = readEmotion(raw);
		const {emotions} = await this.list();
		if (!emotions.some(x => x.name === e.name) && emotions.length >= EMOTION_LIMITS.emotions) throw new EmotionError(`At most ${EMOTION_LIMITS.emotions} emotions`);
		const file = path.join(this.#dir, `${e.name}.json`);
		await writeFileAtomic(file, `${JSON.stringify(compactEmotion(e), null, '\t')}\n`);
		return e;
	}

	async remove(name: string): Promise<boolean> {
		if (!EMOTION_NAME.test(name)) throw new EmotionError('Not an emotion name');
		await this.#init();
		const file = path.join(this.#dir, `${name}.json`);
		const had = await readFile(file).then(() => true, () => false);
		await rm(file, {force: true});
		return had;
	}
}

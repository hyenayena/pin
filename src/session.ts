import type {Logger} from '../../../src/api.js';
import type {ChatBridge, PinMessage} from './bridge.js';
import {AUDIO, LIMITS} from './config.js';
import type {Devices} from './devices.js';
import {compactEmotion, type Emotions} from './emotions.js';
import {pinGlyphs} from './glyphs.js';
import {newer, type FirmwareStore} from './firmware.js';
import {readPart, type PinLogs} from './logs.js';
import type {Pairings, Pending} from './pairing.js';
import {b64, ephemeral, hmac, newNonce, NONCE_BYTES, open, seal, sessionChannel, shared, type Channel, sameBytes} from './protocol.js';
import {Talk, type LoadVoice} from './talk.js';
import type {WsConnection} from './deps/host.js';

// redact: the chat's own redaction (its provider's, and the log's registered secrets) for everything sent to a pin.
export type Runtime = {devices: Devices; pairings: Pairings; bridge: ChatBridge; firmware: FirmwareStore; log: Logger; redact?: (text: string) => string; emotions?: Emotions; logs?: PinLogs; voice?: LoadVoice};

/** Every string of a message through the redactor: a chat can show a secret it read, and a pin is a second screen. */
export function redactDeep<T>(value: T, redact: (s: string) => string, depth = 0): T {
	if (typeof value === 'string') return redact(value) as T;
	if (depth > 16 || typeof value !== 'object' || value === null) return value;
	if (Array.isArray(value)) return value.map(v => redactDeep(v, redact, depth + 1)) as T;
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = redactDeep(v, redact, depth + 1);
	return out as T;
}

export type LivePin = {name: string; fw: string; since: number; remote: string; send(m: PinMessage): void; close(): void};

const live = new Map<string, LivePin>();
export const livePins = (): ReadonlyMap<string, LivePin> => live;

/** Sends the emotions again to every online pin (after a save, a delete or a hand edit); how many got them. */
export async function sendEmotions(rt: Runtime): Promise<number> {
	const msgs = await emotionMessages(rt);
	let n = 0;
	for (const p of livePins().values()) {
		for (const m of msgs) p.send(m);
		n++;
	}
	return n;
}

/** The pin's emotions: each one, then the names (the pin drops the ones Yena no longer has). */
export async function emotionMessages(rt: Runtime): Promise<PinMessage[]> {
	if (!rt.emotions) return [];
	const {emotions} = await rt.emotions.list();
	return [...emotions.map(e => ({t: 'emotion', e: compactEmotion(e)}) as PinMessage), {t: 'emotions', names: emotions.map(e => e.name)}];
}

const DEV_RE = /^p[0-9a-f]{12}$/;
const FW_RE = /^\d+\.\d+\.\d+$/;

const parse = (s: string): Record<string, unknown> | undefined => {
	try {
		const v = JSON.parse(s) as unknown;
		return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
	} catch {
		return undefined;
	}
};

/** What a pin is offered: the newest release (yena looks at GitHub itself, throttled) when it is newer than the pin's. */
export async function updateOffer(rt: Runtime, fw: string): Promise<PinMessage> {
	const cur = await rt.firmware.latest().catch(err => {
		rt.log.warn('pin firmware check failed', {err});
		return rt.firmware.current();
	});
	if (!cur || !FW_RE.test(fw) || !newer(cur.version, fw)) return {t: 'update', ver: ''};
	return {t: 'update', ver: cur.version, size: cur.size, sha: cur.sha256, url: rt.firmware.issue()};
}

/** One /pin connection: pairing or the hello handshake in text frames, then sealed binary frames only. */
export function serveConnection(ws: WsConnection, rt: Runtime, onAuthenticated: () => void = () => undefined): void {
	const log = rt.log;
	let state: 'start' | 'pairing' | 'auth' | 'online' | 'done' = 'start';
	let pending: Pending | undefined;
	let ch: Channel | undefined;
	let pin: LivePin | undefined;
	let device = '';
	let detach: (() => void) | undefined;
	let busy: Promise<void> = Promise.resolve();
	let takingLogs = false;
	let talk: Talk | undefined;

	const fail = (code: string, why?: string): void => {
		if (state === 'done') return;
		log.info('pin refused', {code, why});
		ws.sendText(JSON.stringify({t: 'error', code}));
		state = 'done';
		ws.close(1008);
	};
	let timer: NodeJS.Timeout | undefined = setTimeout(() => {
		if (state !== 'online' && state !== 'pairing') fail('timeout');
	}, LIMITS.handshakeMs);
	timer.unref();

	const sendSealed = (m: PinMessage): void => {
		if (!ch || ws.closed) return;
		const redact = rt.redact;
		const safe = redactDeep(m, s => pinGlyphs(redact ? redact(s) : s));
		ws.send(seal(ch, Buffer.from(JSON.stringify(safe), 'utf8')));
	};

	const sendAudio = (id: number, pcm?: Buffer): void => {
		if (ch && !ws.closed) ws.send(seal(ch, Buffer.concat([Buffer.from([AUDIO.mark, id]), ...(pcm ? [pcm] : [])])));
	};

	/** The paired pin a pairing request comes from, when it proves the key it still has. */
	const already = async (msg: Record<string, unknown>): Promise<string | undefined> => {
		const m = b64(msg['wm'], 32);
		if (typeof msg['was'] !== 'string' || !DEV_RE.test(msg['was']) || !m) return undefined;
		// quiet: an unknown pin is refused by the caller
		const found = await rt.devices.byDevice(msg['was']).catch(() => undefined);
		return found && sameBytes(hmac(found.key, `again:${String(msg['e'])}`), m) ? found.name : undefined;
	};

	const startPairing = async (msg: Record<string, unknown>): Promise<void> => {
		const ed = b64(msg['e'], 32);
		if (typeof msg['id'] !== 'string' || !/^[0-9a-f]{16}$/.test(msg['id']) || !ed) return fail('invalid');
		const was = await already(msg);
		if (state !== 'start') return;
		const eph = ephemeral();
		pending = {
			...(was !== undefined && {was}),
			remote: ws.remote,
			id: msg['id'],
			ed,
			eph,
			at: Date.now(),
			finish: async (dev, keys) => {
				ws.sendText(JSON.stringify({t: 'paired', dev, m: hmac(keys.ky, `yena:${dev}`).toString('base64')}));
				pending = undefined;
				state = 'start';
				if (timer) clearTimeout(timer);
				timer = setTimeout(() => state !== 'online' && fail('timeout'), LIMITS.handshakeMs);
				timer.unref();
			},
			fail: code => fail(code),
		};
		if (!rt.pairings.add(pending)) {
			pending = undefined;
			return fail('busy');
		}
		state = 'pairing';
		log.info('pin waits for pairing');
		ws.sendText(JSON.stringify({t: 'pair-wait', e: eph.pub.toString('base64')}));
	};

	const hello = async (msg: Record<string, unknown>): Promise<void> => {
		const dev = msg['dev'];
		const ed = b64(msg['e'], 32);
		const nd = b64(msg['n'], NONCE_BYTES);
		if (typeof dev !== 'string' || !DEV_RE.test(dev) || !ed || !nd) return fail('invalid');
		const found = await rt.devices.byDevice(dev).catch(err => {
			log.warn('pin keys unavailable', {err});
			return 'unavailable' as const;
		});
		if (state !== 'start') return;
		// The pin tries again later; "unknown" would make it drop a good key.
		if (found === 'unavailable') return fail('unavailable');
		if (!found) return fail('unknown-device');
		const eph = ephemeral();
		const ny = newNonce();
		try {
			ch = sessionChannel(shared(eph, ed), found.key, dev, ed, eph.pub, nd, ny);
		} catch {
			return fail('invalid');
		}
		device = dev;
		pin = {name: found.name, fw: '', since: Date.now(), remote: ws.remote, send: sendSealed, close: () => ws.close(1000)};
		state = 'auth';
		ws.sendText(JSON.stringify({t: 'hello', e: eph.pub.toString('base64'), n: ny.toString('base64')}));
	};

	const authenticate = async (msg: Record<string, unknown>): Promise<void> => {
		if (msg['t'] !== 'auth' || !pin) return fail('invalid');
		const fw = typeof msg['fw'] === 'string' && FW_RE.test(msg['fw']) ? msg['fw'] : '';
		pin.fw = fw;
		state = 'online';
		if (timer) clearTimeout(timer);
		timer = undefined;
		onAuthenticated();
		rt.devices.confirmed(pin.name, device);
		live.get(pin.name)?.close();
		live.set(pin.name, pin);
		log.info('pin online', {pin: pin.name, fw});
		const reported = typeof msg['debug'] === 'boolean' ? msg['debug'] : undefined;
		const debug = await rt.devices.touch(pin.name, fw, reported).catch(err => (log.warn('pin metadata not read', {err}), undefined));
		const lines = typeof msg['logs'] === 'number' && Number.isInteger(msg['logs']) && msg['logs'] > 0 ? msg['logs'] : 0;
		takingLogs = rt.logs ? await rt.logs.want(pin.name, lines, msg['push'] === true).catch(err => (log.warn('pin log state not read', {err}), false)) : false;
		if (takingLogs) log.info('pin log asked', {pin: pin.name, lines, push: msg['push'] === true});
		if (debug !== undefined) log.info('pin debug mode sent', {pin: pin.name, debug});
		sendSealed({t: 'ready', name: pin.name, ...(takingLogs ? {logs: true} : {}), ...(debug !== undefined ? {debug} : {})});
		// Firmware that can talk says so; it learns the mode before the chat, so it does not show the wrong screen first.
		if (msg['voice'] === true && rt.voice) {
			talk = new Talk({
				load: rt.voice,
				send: sendSealed,
				audio: sendAudio,
				say: (text, listener) => rt.bridge.handle({t: 'send', x: text}, listener),
				...(rt.redact && {redact: rt.redact}),
				log,
			});
			await talk.start().catch(err => log.warn('pin voice state not read', {err}));
			if (ws.closed) return talk.close();
		}
		detach = rt.bridge.attach(sendSealed);
		for (const m of await emotionMessages(rt).catch(err => (log.warn('pin emotions not read', {err}), []))) sendSealed(m);
		const offer = await updateOffer(rt, fw);
		if (offer['ver']) sendSealed(offer);
	};

	const onlineMessage = async (msg: Record<string, unknown>): Promise<void> => {
		if (!pin) return;
		if (msg['t'] === 'update?') {
			sendSealed(await updateOffer(rt, pin.fw));
			return;
		}
		if (msg['t'] === 'logs') {
			const part = takingLogs && rt.logs ? readPart(msg) : undefined;
			if (!part || !rt.logs) return;
			await rt.logs.store(pin.name, part);
			sendSealed({t: 'logs-ok', id: part.id});
			if (part.left === 0) log.info('pin log taken', {pin: pin.name});
			return;
		}
		if (msg['t'] === 'forget') {
			log.info('pin forgot its pairing', {pin: pin.name});
			await rt.devices.remove(pin.name).catch(err => log.warn('pin not removed', {err}));
			await rt.logs?.reset(pin.name).catch(err => log.warn('pin log state not reset', {err}));
			ws.close(1000);
			return;
		}
		for (const reply of await rt.bridge.handle(msg)) sendSealed(reply);
	};

	const serial = (fn: () => Promise<void>): void => {
		busy = busy.then(fn).catch(err => {
			log.warn('pin message failed', {err});
		});
	};

	ws.listen({
		onText(s) {
			const msg = s.length <= 2048 ? parse(s) : undefined;
			if (!msg) return fail('invalid');
			if (state === 'start' && msg['t'] === 'pair' && msg['v'] === 1) return serial(() => startPairing(msg));
			if (state === 'start' && msg['t'] === 'hello' && msg['v'] === 1) return serial(() => hello(msg));
			if (state === 'pairing' && msg['t'] === 'pair-proof' && pending && !pending.proof) {
				const m = b64(msg['m'], 32);
				if (!m) return fail('invalid');
				pending.proof = m;
				return;
			}
			fail('invalid');
		},
		onMessage(b) {
			if ((state !== 'auth' && state !== 'online') || !ch) return fail('invalid');
			const plain = open(ch, b);
			if (!plain) {
				log.warn('pin frame does not authenticate', {pin: pin?.name});
				state = 'done';
				return ws.close(1008);
			}
			if (plain[0] === AUDIO.mark) {
				if (state === 'online') talk?.audio(plain.subarray(2));
				return;
			}
			const msg = parse(plain.toString('utf8'));
			if (!msg || typeof msg['t'] !== 'string') return;
			if (state === 'auth') return serial(() => authenticate(msg));
			// Not behind the other messages: the audio frames between them are not either.
			if (msg['t'] === 'rec') return talk?.rec(msg);
			if (msg['t'] === 'hush') return talk?.hush();
			if (msg['t'] === 'stop') talk?.hush();
			serial(() => onlineMessage(msg));
		},
		onClose() {
			state = 'done';
			if (timer) clearTimeout(timer);
			if (pending) rt.pairings.remove(pending);
			detach?.();
			talk?.close();
			if (pin && live.get(pin.name)?.send === pin.send) {
				live.delete(pin.name);
				log.info('pin offline', {pin: pin.name});
			}
		},
	});
}

import type {Logger} from '../../../src/api.js';
import type {PinMessage, TurnListener} from './bridge.js';
import {AUDIO, LIMITS} from './config.js';
import {sanitizeText} from './deps/core.js';
import type {Voice} from './deps/voice.js';

export type LoadVoice = () => Promise<Voice | string | undefined>;

export type TalkPort = {
	load: LoadVoice;
	send(m: PinMessage): void;
	/** One audio frame to the pin; no PCM: the speech with this id is over. */
	audio(id: number, pcm?: Buffer): void;
	/** Gives a spoken message to the chat; the listener hears its answer. */
	say(text: string, listener: TurnListener): Promise<PinMessage[]>;
	redact?: (text: string) => string;
	log: Logger;
};

const wait = (ms: number, signal: AbortSignal): Promise<void> =>
	new Promise(resolve => {
		const done = (): void => {
			clearTimeout(timer);
			signal.removeEventListener('abort', done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal.addEventListener('abort', done, {once: true});
		if (signal.aborted) done();
	});

/** Reads one answer aloud on one pin, sentence by sentence, a few seconds ahead of its speaker. */
class Reader implements TurnListener {
	readonly #port: TalkPort;
	readonly #voice: Voice;
	readonly #id: number;
	readonly #stop = new AbortController();
	readonly #text: ReturnType<Voice['spoken']>;
	#queue: string[] = [];
	#chars = 0;
	#deltas = false;
	#ended = false;
	#running = false;
	#began = false;
	/** When the pin will have played all that was sent, by this clock. */
	#playedAt = 0;

	constructor(port: TalkPort, voice: Voice, id: number) {
		this.#port = port;
		this.#voice = voice;
		this.#id = id;
		this.#text = voice.spoken();
	}

	delta(text: string): void {
		this.#deltas = true;
		this.#add(this.#text.push(text));
	}

	/** A whole block of the answer: the end of the deltas that made it, or all of it when there were none. */
	text(text: string): void {
		if (!this.#deltas) this.#add(this.#text.push(text));
		this.#deltas = false;
		this.#add(this.#text.end());
	}

	ask(questions: string[]): void {
		this.#add(this.#text.end());
		this.#add(questions);
	}

	end(): void {
		if (this.#ended) return;
		this.#add(this.#text.end());
		this.#ended = true;
		void this.#run();
	}

	stop(): void {
		this.#queue = [];
		this.#stop.abort();
	}

	#add(pieces: string[]): void {
		if (this.#stop.signal.aborted || this.#ended) return;
		for (const piece of pieces) {
			if (this.#chars >= LIMITS.speakChars) return;
			const safe = (this.#port.redact ? this.#port.redact(piece) : piece).slice(0, LIMITS.speakChars);
			this.#chars += safe.length;
			this.#queue.push(safe);
			if (this.#chars >= LIMITS.speakChars) this.#port.send({t: 'err', x: 'The rest is in the chat in Yena'});
		}
		void this.#run();
	}

	async #run(): Promise<void> {
		const {signal} = this.#stop;
		if (this.#running || signal.aborted) return;
		this.#running = true;
		try {
			for (let piece = this.#queue.shift(); piece !== undefined; piece = this.#queue.shift()) {
				for await (const pcm of this.#voice.service.speak(piece, {signal})) {
					if (signal.aborted) return;
					await this.#play(pcm);
				}
			}
			if (this.#ended && this.#began && !signal.aborted) {
				this.#port.audio(this.#id);
				this.#stop.abort();
			}
		} catch (err) {
			if (signal.aborted) return;
			this.#port.log.warn('pin speech failed', {err});
			this.#port.send({t: 'err', x: sanitizeText(this.#voice.reason(err) ?? 'The answer could not be spoken', 160)});
			if (this.#began) this.#port.audio(this.#id);
			this.stop();
		} finally {
			this.#running = false;
		}
	}

	async #play(pcm: Buffer): Promise<void> {
		const {signal} = this.#stop;
		for (let at = 0; at < pcm.length; at += AUDIO.chunkBytes) {
			const ahead = this.#playedAt - Date.now();
			if (ahead > AUDIO.aheadMs) await wait(ahead - AUDIO.aheadMs, signal);
			if (signal.aborted) return;
			const part = pcm.subarray(at, at + AUDIO.chunkBytes);
			this.#began = true;
			this.#port.audio(this.#id, part);
			this.#playedAt = Math.max(this.#playedAt, Date.now()) + (part.length / AUDIO.bytesPerSecond) * 1000;
		}
	}
}

/** The answer to a message that a newer recording overtook: it is written, not spoken. */
const SILENT: TurnListener = {delta() {}, text() {}, ask() {}, end() {}};

/** `no`: the pin's number of it, which its `heard` carries; a pin before 0.8.4 gives none. */
type Recording = {parts: Buffer[]; bytes: number; answer: boolean; no: number | undefined; gone: AbortController};

/** Talking on one connected pin: its recordings become messages (or an answer to a question), the answers speech. */
export class Talk {
	readonly #port: TalkPort;
	/** The one the pin records now. */
	#rec: Recording | undefined;
	/** The newest one: only its answer is spoken. */
	#newest: Recording | undefined;
	/** Those being turned into text. */
	readonly #hearing = new Set<Recording>();
	/** Settles when all before are told and in the chat: they arrive there in the order they were spoken. */
	#told: Promise<void> = Promise.resolve();
	#reader: Reader | undefined;
	#speech = 0;
	#mode = '';
	#timer: NodeJS.Timeout | undefined;
	#closed = false;

	constructor(port: TalkPort) {
		this.#port = port;
	}

	/** What the pin shows: `none` its keyboard, `on` only its eyes, `off` its eyes and `why` when the button is held. */
	async mode(): Promise<PinMessage> {
		const v = await this.#port.load();
		if (v === undefined) return {t: 'voice', mode: 'none'};
		if (typeof v === 'string') return {t: 'voice', mode: 'off', why: v};
		const s = await v.service.status().catch(err => void this.#port.log.debug('voice status not read', {err}));
		const side = s && !s.hear.ready ? s.hear : s && !s.speak.ready ? s.speak : undefined;
		if (s && !side) return {t: 'voice', mode: 'on'};
		return {t: 'voice', mode: 'off', why: sanitizeText(side?.problem ?? 'The voice module does not answer', 160)};
	}

	async #tell(): Promise<void> {
		const m = await this.mode();
		const now = JSON.stringify(m);
		if (this.#closed || now === this.#mode) return;
		this.#mode = now;
		this.#port.send(m);
	}

	/** Tells the pin the mode, now and whenever it changes. */
	async start(): Promise<void> {
		await this.#tell();
		if (this.#closed) return;
		this.#timer = setInterval(() => void this.#tell().catch(err => this.#port.log.debug('pin not told about the voice', {err})), LIMITS.voiceCheckMs);
		this.#timer.unref();
	}

	/**
	 * `rec`: the button is held (`on`) or let go; `cancel` drops the recording; `answer`: only the words are wanted. A new
	 * one silences the speech. One before it that is not text yet still becomes a message, unless this one turns out to be
	 * a tap (`cancel`), the one before was an answer (it is given anew), or the pin cannot tell the two `heard` apart.
	 */
	rec(msg: Record<string, unknown>): void {
		if (msg['on'] === true) {
			this.hush();
			const no = Number.isSafeInteger(msg['n']) ? (msg['n'] as number) : undefined;
			for (const r of [...this.#hearing]) if (no === undefined || r.answer) this.#forget(r);
			this.#rec = this.#newest = {parts: [], bytes: 0, answer: msg['answer'] === true, no, gone: new AbortController()};
			void this.#warm();
			return;
		}
		const rec = this.#rec;
		this.#rec = undefined;
		if (msg['cancel'] === true) for (const r of [...this.#hearing]) this.#forget(r);
		if (!rec || msg['cancel'] === true) return;
		this.#hearing.add(rec);
		const done = this.#recognise(rec, this.#told)
			.catch(err => this.#port.log.warn('pin recording not sent', {err}))
			.finally(() => this.#hearing.delete(rec));
		// One that is dropped holds up nobody, however long its provider takes to notice.
		this.#told = Promise.race([done, new Promise<void>(resolve => rec.gone.signal.addEventListener('abort', () => resolve(), {once: true}))]);
	}

	#forget(rec: Recording): void {
		this.#hearing.delete(rec);
		rec.gone.abort();
	}

	async #warm(): Promise<void> {
		try {
			const v = await this.#port.load();
			if (typeof v === 'object') await v.service.warm();
		} catch {
			// quiet: the recording itself will tell
		}
	}

	audio(pcm: Buffer): void {
		const rec = this.#rec;
		if (!rec || pcm.length % 2 !== 0 || rec.bytes + pcm.length > LIMITS.recSeconds * AUDIO.bytesPerSecond) return;
		rec.parts.push(pcm);
		rec.bytes += pcm.length;
	}

	/** Every recording is answered with one `heard`, empty when there is nothing to use. */
	async #recognise(rec: Recording, before: Promise<void>): Promise<void> {
		const {signal} = rec.gone;
		const heard = (x: string): void => this.#port.send({t: 'heard', x, ...(rec.no !== undefined && {n: rec.no})});
		let v: Awaited<ReturnType<LoadVoice>>;
		let text: string;
		try {
			v = await this.#port.load();
			if (typeof v !== 'object') throw new Error(v ?? 'There is no voice module in Yena');
			text = sanitizeText(await v.service.transcribe(Buffer.concat(rec.parts), {signal}), LIMITS.sendChars).trim();
		} catch (err) {
			await before;
			if (signal.aborted || this.#closed) return;
			this.#port.log.warn('pin recording not recognised', {err});
			const why = typeof v! === 'object' ? (v.reason(err) ?? 'The speech was not recognised') : (err as Error).message;
			this.#port.send({t: 'err', x: sanitizeText(why, 160)});
			heard('');
			return;
		}
		await before;
		if (signal.aborted || this.#closed) return;
		// From here on it is a message; a tap stops its answer, as any other.
		this.#hearing.delete(rec);
		heard(text);
		if (!text || rec.answer) return;
		let listener = SILENT;
		if (rec === this.#newest) {
			this.#speech = (this.#speech % 255) + 1;
			this.#reader?.stop();
			listener = this.#reader = new Reader(this.#port, v, this.#speech);
		}
		for (const reply of await this.#port.say(text, listener)) this.#port.send(reply);
	}

	/** Stops speaking; the chat goes on. */
	hush(): void {
		this.#reader?.stop();
		this.#reader = undefined;
	}

	close(): void {
		this.#closed = true;
		if (this.#timer) clearInterval(this.#timer);
		this.#rec = undefined;
		for (const r of [...this.#hearing]) this.#forget(r);
		this.hush();
	}
}

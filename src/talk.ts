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

/** Talking on one connected pin: its recordings become messages (or an answer to a question), the answers speech. */
export class Talk {
	readonly #port: TalkPort;
	#rec: {parts: Buffer[]; bytes: number; answer: boolean} | undefined;
	#hearing: AbortController | undefined;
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
		const s = await v.service.status().catch(() => undefined);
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
		this.#timer = setInterval(() => void this.#tell().catch(() => undefined), LIMITS.voiceCheckMs);
		this.#timer.unref();
	}

	/** `rec`: the button is held (`on`) or let go; `cancel` drops the recording; `answer`: only the words are wanted. */
	rec(msg: Record<string, unknown>): void {
		if (msg['on'] === true) {
			this.hush();
			this.#hearing?.abort();
			this.#rec = {parts: [], bytes: 0, answer: msg['answer'] === true};
			void this.#warm();
			return;
		}
		const rec = this.#rec;
		this.#rec = undefined;
		if (!rec || msg['cancel'] === true) return;
		this.#recognise(Buffer.concat(rec.parts), rec.answer).catch(err => this.#port.log.warn('pin recording not sent', {err}));
	}

	async #warm(): Promise<void> {
		try {
			const v = await this.#port.load();
			if (typeof v === 'object') await v.service.warm();
		} catch {
			// the recording itself will tell
		}
	}

	audio(pcm: Buffer): void {
		const rec = this.#rec;
		if (!rec || pcm.length % 2 !== 0 || rec.bytes + pcm.length > LIMITS.recSeconds * AUDIO.bytesPerSecond) return;
		rec.parts.push(pcm);
		rec.bytes += pcm.length;
	}

	/** Every recording is answered with one `heard`, empty when there is nothing to use. */
	async #recognise(pcm: Buffer, answer: boolean): Promise<void> {
		const gone = new AbortController();
		this.#hearing = gone;
		const {signal} = gone;
		let v: Awaited<ReturnType<LoadVoice>>;
		let text: string;
		try {
			v = await this.#port.load();
			if (typeof v !== 'object') throw new Error(v ?? 'There is no voice module in Yena');
			text = sanitizeText(await v.service.transcribe(pcm, {signal}), LIMITS.sendChars).trim();
		} catch (err) {
			if (signal.aborted || this.#closed) return;
			this.#port.log.warn('pin recording not recognised', {err});
			const why = typeof v! === 'object' ? (v.reason(err) ?? 'The speech was not recognised') : (err as Error).message;
			this.#port.send({t: 'err', x: sanitizeText(why, 160)});
			this.#port.send({t: 'heard', x: ''});
			return;
		}
		if (signal.aborted || this.#closed) return;
		this.#port.send({t: 'heard', x: text});
		if (!text || answer) return;
		this.#speech = (this.#speech % 255) + 1;
		const reader = new Reader(this.#port, v, this.#speech);
		this.#reader?.stop();
		this.#reader = reader;
		for (const reply of await this.#port.say(text, reader)) this.#port.send(reply);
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
		this.#hearing?.abort();
		this.hush();
	}
}

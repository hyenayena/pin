import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {test} from 'node:test';
import {ChatBridge, type PinMessage} from '../src/bridge.js';
import type {ChatEvent, ChatSession} from '../src/deps/chat.js';
import {loadVoice, type Voice} from '../src/deps/voice.js';
import {noopLog} from '../src/deps/host.js';
import {Talk} from '../src/talk.js';

class Told extends Error {}

type Fake = {voice: Voice; heard: Buffer[]; spoke: string[]; problem: {hear?: string; speak?: string}; text: string; fail?: Error; seconds: number};

function fakeVoice(): Fake {
	const f: Fake = {
		heard: [],
		spoke: [],
		problem: {},
		text: 'запусти тести',
		seconds: 0.2,
		voice: {
			service: {
				status: async () => {
					const side = (problem?: string) => ({ready: problem === undefined, ...(problem !== undefined && {problem})});
					return {hear: side(f.problem.hear), speak: side(f.problem.speak)};
				},
				transcribe: async pcm => {
					f.heard.push(pcm);
					if (f.fail) throw f.fail;
					return f.text;
				},
				async *speak(text) {
					f.spoke.push(text);
					yield Buffer.alloc(32_000 * f.seconds, 1);
				},
				warm: async () => undefined,
			},
			spoken: () => {
				let rest = '';
				return {
					push: t => {
						const parts = (rest + t).split(/(?<=\.) /);
						rest = parts.pop() ?? '';
						return parts;
					},
					end: () => {
						const last = rest;
						rest = '';
						return last ? [last] : [];
					},
				};
			},
			reason: err => (err instanceof Told ? err.message : undefined),
		},
	};
	return f;
}

function fakeChat(): {s: ChatSession; emit(e: ChatEvent): void; sent: string[]; contexts: (string | undefined)[]; set(state: 'idle' | 'running'): void} {
	const subs = new Set<(e: ChatEvent) => void>();
	const sent: string[] = [];
	const contexts: (string | undefined)[] = [];
	const s = {
		state: 'idle',
		pendingPermissions: [],
		subscribe: (cb: (e: ChatEvent) => void) => {
			subs.add(cb);
			return () => subs.delete(cb);
		},
		send: (t: string, o?: {context?: string}) => {
			sent.push(t);
			contexts.push(o?.context);
		},
	} as unknown as ChatSession & {state: string};
	const emit = (e: ChatEvent): void => subs.forEach(cb => cb(e));
	return {
		s,
		emit,
		sent,
		contexts,
		set: state => {
			s.state = state;
			emit({type: 'state', state});
		},
	};
}

const until = async (ok: () => boolean): Promise<void> => {
	for (let i = 0; i < 400 && !ok(); i++) await new Promise(r => setTimeout(r, 5));
	assert.ok(ok());
};

function setup(v: Voice | string | undefined) {
	const chat = fakeChat();
	const bridge = new ChatBridge(() => chat.s, noopLog);
	const shown: PinMessage[] = [];
	bridge.attach(m => shown.push(m));
	bridge.follow();
	const got: PinMessage[] = [];
	const audio: {id: number; bytes: number}[] = [];
	const talk = new Talk({
		load: async () => v,
		send: m => got.push(m),
		audio: (id, pcm) => audio.push({id, bytes: pcm?.length ?? 0}),
		say: (text, listener) => bridge.handle({t: 'send', x: text}, listener),
		redact: s => s.replaceAll('sk-1', 'key'),
		log: noopLog,
	});
	const record = (msg: Record<string, unknown> = {}): void => {
		talk.rec({t: 'rec', on: true, ...msg});
		talk.audio(Buffer.alloc(3200, 1));
		talk.audio(Buffer.alloc(3200, 2));
		talk.rec({t: 'rec', on: false});
	};
	return {chat: {...chat, shown}, got, audio, talk, record};
}

const delta = (text: string): ChatEvent => ({type: 'ui', event: {kind: 'text-delta', text}}) as ChatEvent;
const block = (text: string): ChatEvent => ({type: 'ui', event: {kind: 'text', messageId: 'm', text}}) as ChatEvent;
const turnEnd = {type: 'turn-end', outcome: 'ok'} as ChatEvent;

test('the pin is told its mode: keyboard without the module, eyes with it, and why it does not work', async () => {
	assert.deepEqual(await setup(undefined).talk.mode(), {t: 'voice', mode: 'none'});
	assert.deepEqual(await setup('It does not load').talk.mode(), {t: 'voice', mode: 'off', why: 'It does not load'});
	const f = fakeVoice();
	const t = setup(f.voice).talk;
	assert.deepEqual(await t.mode(), {t: 'voice', mode: 'on'});
	f.problem = {speak: 'No models'};
	assert.deepEqual(await t.mode(), {t: 'voice', mode: 'off', why: 'No models'});
});

test('a spoken message says so to the assistant, one that waited in the queue too', async () => {
	const {chat, record} = setup(fakeVoice().voice);
	record();
	await until(() => chat.sent.length === 1);
	chat.set('running');
	record();
	await until(() => chat.shown.length > 0);
	await new Promise(r => setTimeout(r, 30));
	assert.equal(chat.sent.length, 1);
	chat.set('idle');
	assert.equal(chat.sent.length, 2);
	for (const c of chat.contexts) assert.match(c ?? '', /the user's pin, said aloud/);
});

test('a recording becomes a message, and its answer is spoken by sentences without secrets', async () => {
	const f = fakeVoice();
	const {chat, got, audio, record} = setup(f.voice);
	record();
	await until(() => chat.sent.length === 1);
	assert.equal(f.heard[0]?.length, 6400);
	assert.deepEqual(got, [{t: 'heard', x: 'запусти тести'}]);
	chat.set('running');
	chat.emit(delta('Перше речення. Ключ '));
	await until(() => f.spoke.length === 1);
	chat.emit(delta('sk-1 тут.'));
	chat.emit(block('Перше речення. Ключ sk-1 тут.'));
	chat.emit(block('Без дельт.'));
	chat.emit(turnEnd);
	chat.set('idle');
	await until(() => audio.at(-1)?.bytes === 0);
	assert.deepEqual(f.spoke, ['Перше речення.', 'Ключ key тут.', 'Без дельт.']);
	assert.deepEqual(new Set(audio.map(a => a.id)), new Set([1]));
	assert.equal(audio.reduce((n, a) => n + a.bytes, 0), 3 * 6400);

	// A turn nobody asked for by voice is not spoken.
	chat.emit(block('Мовчки.'));
	chat.emit(turnEnd);
	assert.equal(f.spoke.length, 3);
});

test('speech runs a few seconds ahead at most, and a new recording or hush stops it', async () => {
	const f = fakeVoice();
	f.seconds = 20;
	const {chat, audio, talk, record} = setup(f.voice);
	record();
	await until(() => chat.sent.length === 1);
	chat.emit(block('Довго.'));
	await until(() => audio.length >= 40);
	await new Promise(r => setTimeout(r, 30));
	assert.ok(audio.length <= 43, String(audio.length));
	talk.rec({t: 'rec', on: true});
	const n = audio.length;
	chat.emit(block('Ще.'));
	chat.emit(turnEnd);
	await new Promise(r => setTimeout(r, 250));
	assert.equal(audio.length, n);
	assert.deepEqual(f.spoke, ['Довго.']);
	talk.close();
});

test('a press cuts an answer before its first word, in the middle and at its end; all of it stays in the chat', async () => {
	for (const when of ['before', 'middle', 'end'] as const) {
		const f = fakeVoice();
		f.seconds = when === 'middle' ? 20 : 0.2;
		const {chat, got, audio, talk, record} = setup(f.voice);
		record({n: 1});
		await until(() => chat.sent.length === 1);
		chat.set('running');
		if (when !== 'before') {
			chat.emit(block('Перше.'));
			await until(() => audio.length >= (when === 'middle' ? 40 : 2));
		}
		if (when === 'end') {
			chat.emit(turnEnd);
			chat.set('idle');
			await until(() => audio.at(-1)?.bytes === 0);
		}
		talk.rec({t: 'rec', on: true, n: 2});
		const frames = audio.length;
		const spoken = f.spoke.length;
		if (when !== 'end') {
			chat.emit(block('Решта відповіді.'));
			chat.emit(turnEnd);
			chat.set('idle');
			assert.ok(chat.shown.some(m => m['x'] === 'Решта відповіді.'), when);
		}
		talk.audio(Buffer.alloc(3200, 1));
		await new Promise(r => setTimeout(r, 20));
		assert.equal(audio.length, frames, when);
		assert.equal(f.spoke.length, spoken, when);
		talk.rec({t: 'rec', on: false});
		await until(() => chat.sent.length === 2);
		f.seconds = 0.2;
		chat.emit(block('Нова.'));
		await until(() => audio.length > frames);
		// The new answer is another speech, after the `heard` of its recording.
		assert.equal(audio.at(-1)?.id, 2);
		assert.deepEqual(got.filter(m => m.t === 'heard').map(m => m['n']), [1, 2]);
		talk.close();
	}
});

test('a press while the chat works does not stop it, and quick presses neither speak nor send', async () => {
	const f = fakeVoice();
	const {chat, got, audio, talk, record} = setup(f.voice);
	record({n: 1});
	await until(() => chat.sent.length === 1);
	chat.set('running');
	chat.emit(block('Почав.'));
	await until(() => audio.length >= 2);
	const frames = audio.length;
	for (let n = 2; n < 12; n++) {
		talk.rec({t: 'rec', on: true, n});
		talk.audio(Buffer.alloc(640, 1));
		talk.rec({t: 'rec', on: false, cancel: true});
	}
	record({n: 12});
	await until(() => got.filter(m => m.t === 'heard').length === 2);
	chat.emit(block('Далі.'));
	chat.emit(turnEnd);
	assert.equal(chat.sent.length, 1);
	assert.equal(f.heard.length, 2);
	chat.set('idle');
	await until(() => chat.sent.length === 2);
	assert.equal(audio.length, frames);
	chat.emit(block('Нова.'));
	chat.emit(turnEnd);
	await until(() => audio.at(-1)?.bytes === 0);
	assert.deepEqual(f.spoke, ['Почав.', 'Нова.']);
	assert.deepEqual(got.filter(m => m.t === 'heard').map(m => m['n']), [1, 12]);
});

test('a message still being recognised when the next one is recorded is kept, in order and unspoken; a tap or an older pin drops it', async () => {
	const f = fakeVoice();
	const {chat, got, talk, record} = setup(f.voice);
	const waits: ((text: string) => void)[] = [];
	const signals: (AbortSignal | undefined)[] = [];
	// A provider that does not notice an abort.
	f.voice.service.transcribe = (_pcm, opts) => {
		signals.push(opts?.signal);
		return new Promise(resolve => waits.push(resolve));
	};
	const heard = () => got.filter(m => m.t === 'heard');
	record({n: 1});
	record({n: 2});
	await until(() => waits.length === 2);
	waits[1]!('друге');
	await new Promise(r => setTimeout(r, 10));
	assert.deepEqual(heard(), []);
	waits[0]!('перше');
	await until(() => chat.sent.length === 2);
	assert.deepEqual(heard(), [{t: 'heard', x: 'перше', n: 1}, {t: 'heard', x: 'друге', n: 2}]);
	assert.match(chat.sent[0]!, /перше/);
	assert.match(chat.sent[1]!, /друге/);

	record({n: 3});
	await until(() => waits.length === 3);
	talk.rec({t: 'rec', on: true, n: 4});
	assert.equal(signals[2]?.aborted, false);
	talk.rec({t: 'rec', on: false, cancel: true});
	assert.equal(signals[2]?.aborted, true);

	// The dropped one never answers; the next is not held up by it. An answer to a question is given anew.
	record({n: 5, answer: true});
	await until(() => waits.length === 4);
	record({n: 6, answer: true});
	await until(() => waits.length === 5);
	assert.equal(signals[3]?.aborted, true);
	waits[4]!('синій');
	await until(() => heard().length === 3);
	assert.deepEqual(heard()[2], {t: 'heard', x: 'синій', n: 6});

	record();
	await until(() => waits.length === 6);
	record();
	await until(() => waits.length === 7);
	assert.equal(signals[5]?.aborted, true);
	waits[6]!('старий пін');
	await until(() => heard().length === 4);
	assert.deepEqual(heard()[3], {t: 'heard', x: 'старий пін'});
});

test('nothing heard, a failure, a cancel and an answer send nothing to the chat', async () => {
	const f = fakeVoice();
	const {chat, got, talk, record} = setup(f.voice);
	f.text = '';
	record();
	await until(() => got.length === 1);
	assert.deepEqual(got.splice(0), [{t: 'heard', x: ''}]);
	f.fail = new Told('The key was refused');
	record();
	await until(() => got.length === 2);
	assert.deepEqual(got.splice(0), [{t: 'err', x: 'The key was refused'}, {t: 'heard', x: ''}]);
	f.fail = new Error('at /secret/path');
	record();
	await until(() => got.length === 2);
	assert.deepEqual(got.splice(0)[0], {t: 'err', x: 'The speech was not recognised'});
	delete f.fail;
	f.text = 'друга';
	record({answer: true});
	await until(() => got.length === 1);
	assert.deepEqual(got.splice(0), [{t: 'heard', x: 'друга'}]);
	const n = f.heard.length;
	talk.rec({t: 'rec', on: true});
	talk.rec({t: 'rec', on: false, cancel: true});
	talk.rec({t: 'rec', on: false});
	await new Promise(r => setTimeout(r, 20));
	assert.equal(f.heard.length, n);
	assert.deepEqual(chat.sent, []);
});

test('a message spoken while the chat works waits, and its own answer is the one spoken', async () => {
	const f = fakeVoice();
	const {chat, got, record} = setup(f.voice);
	chat.set('running');
	record();
	await until(() => got.length === 2);
	assert.equal(got[1]?.t, 'err');
	chat.emit(block('Стара відповідь.'));
	chat.emit(turnEnd);
	chat.set('idle');
	assert.equal(chat.sent.length, 1);
	chat.emit(block('Нова відповідь.'));
	chat.emit({type: 'permission-requested', request: {kind: 'question', id: 'q', questions: [{question: 'Який колір?', header: 'h', multiSelect: false, options: []}]}} as unknown as ChatEvent);
	chat.emit(turnEnd);
	await until(() => f.spoke.length === 2);
	assert.deepEqual(f.spoke, ['Нова відповідь.', 'Який колір?']);
});

test('a long answer is cut and says so', async () => {
	const f = fakeVoice();
	f.seconds = 0.1;
	const {chat, got, record} = setup(f.voice);
	record();
	await until(() => chat.sent.length === 1);
	for (let i = 0; i < 5; i++) chat.emit(block('а'.repeat(600)));
	chat.emit(turnEnd);
	await until(() => f.spoke.length === 3);
	assert.deepEqual(got.filter(m => m.t === 'err'), [{t: 'err', x: 'The rest is in the chat in Yena'}]);
});

test('the voice module, when it is installed, fits what the pin expects', async () => {
	const installed = existsSync(new URL('../../voice/yena.json', import.meta.url));
	const v = await loadVoice();
	// Not started in this process, so there is no service; without the module there is no voice at all.
	assert.equal(v, installed ? 'The voice module is not running' : undefined);
});

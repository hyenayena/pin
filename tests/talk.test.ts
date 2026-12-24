import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {test} from 'node:test';
import {ChatBridge, type PinMessage} from '../src/bridge.js';
import type {ChatEvent, ChatSession} from '../src/deps/chat.js';
import {loadVoice, type Voice} from '../src/deps/voice.js';
import {noopLog} from '../src/log.js';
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

function fakeChat(): {s: ChatSession; emit(e: ChatEvent): void; sent: string[]; set(state: 'idle' | 'running'): void} {
	const subs = new Set<(e: ChatEvent) => void>();
	const sent: string[] = [];
	const s = {
		state: 'idle',
		pendingPermissions: [],
		subscribe: (cb: (e: ChatEvent) => void) => {
			subs.add(cb);
			return () => subs.delete(cb);
		},
		send: (t: string) => sent.push(t),
	} as unknown as ChatSession & {state: string};
	const emit = (e: ChatEvent): void => subs.forEach(cb => cb(e));
	return {
		s,
		emit,
		sent,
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
	return {chat, got, audio, talk, record};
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

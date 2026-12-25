import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {askMessage, ChatBridge, decisionFor, screenText} from '../src/bridge.js';
import {FirmwareStore, imageVersion, newer} from '../src/firmware.js';
import {noopLog} from '../src/log.js';
import {normalizeCode, open, seal, type Channel} from '../src/protocol.js';
import {RateGate} from '../src/rate.js';
import {buildFrame, OP, parseFrame} from '../src/ws.js';
import type {ChatEvent, ChatSession, PermissionDecision, PermissionRequest} from '../src/deps/chat.js';

test('pairing codes are read the way people type them', () => {
	assert.equal(normalizeCode('abcd-efgh-jkmn'), 'ABCDEFGHJKMN');
	assert.equal(normalizeCode(' ABCD EFGH 01OI '), 'ABCDEFGH0101');
	assert.equal(normalizeCode('ABCDEFGHJKMU'), undefined);
	assert.equal(normalizeCode('ABC'), undefined);
});

test('sealed frames need the right key and the right order', () => {
	const key = Buffer.alloc(32, 1);
	const a: Channel = {tx: key, rx: Buffer.alloc(32, 2), ntx: 0n, nrx: 0n};
	const b: Channel = {tx: Buffer.alloc(32, 2), rx: key, ntx: 0n, nrx: 0n};
	const one = seal(a, Buffer.from('one'));
	const two = seal(a, Buffer.from('two'));
	assert.equal(open(b, two), undefined);
	assert.equal(open(b, one)?.toString(), 'one');
	assert.equal(open(b, one), undefined);
	assert.equal(open(b, two)?.toString(), 'two');
});

function image(project: string, version: string, size = 1024): Buffer {
	const b = Buffer.alloc(size);
	b[0] = 0xe9;
	b.writeUInt32LE(0xabcd5432, 32);
	b.write(version, 48, 'latin1');
	b.write(project, 80, 'latin1');
	return b;
}

test('only yenapin app images with an x.y.z version are handed out', async () => {
	assert.equal(imageVersion(image('yenapin', '1.2.3')), '1.2.3');
	assert.throws(() => imageVersion(image('cat_toy', '1.2.3')), /not yenapin/);
	assert.throws(() => imageVersion(image('yenapin', 'dev')), /x\.y\.z/);
	const bad = image('yenapin', '1.2.3');
	bad[0] = 0;
	assert.throws(() => imageVersion(bad), /ESP32/);
	assert.equal(newer('0.2.0', '0.1.9'), true);
	assert.equal(newer('0.1.0', '0.1.0'), false);
	assert.equal(newer('0.10.0', '0.9.9'), true);

	const store = new FirmwareStore(await mkdtemp(path.join(os.tmpdir(), 'pinfw-')));
	const fw = await store.put(image('yenapin', '0.2.0'));
	assert.equal(fw.version, '0.2.0');
	const url = store.issue();
	assert.match(url, /^\/pin\/fw\/[0-9a-f]{32}$/);
	assert.equal(store.download(url.split('/').at(-1))?.length, 1024);
	assert.equal(store.download('0'.repeat(32)), undefined);
});

test('a release is checked against SHA256SUMS and its own version', async () => {
	const store = new FirmwareStore(await mkdtemp(path.join(os.tmpdir(), 'pinfw-')));
	const img = image('yenapin', '0.3.0');
	const sum = createHash('sha256').update(img).digest('hex');
	const files: Record<string, Buffer> = {
		'https://github.com/hyenayena/yenapin/releases/download/v0.3.0/SHA256SUMS': Buffer.from(`${sum}  yenapin.bin\n`),
		'https://github.com/hyenayena/yenapin/releases/download/v0.3.0/yenapin.bin': img,
	};
	const fetcher = async (url: string) => {
		if (url.endsWith('/releases/latest')) return {ok: true, status: 200, url: 'https://github.com/hyenayena/yenapin/releases/tag/v0.3.0', bytes: async () => Buffer.alloc(0)};
		const f = files[url];
		return {ok: f !== undefined, status: f ? 200 : 404, bytes: async () => f ?? Buffer.alloc(0)};
	};
	assert.equal((await store.fetchRelease(undefined, fetcher)).version, '0.3.0');
	files['https://github.com/hyenayena/yenapin/releases/download/v0.3.0/yenapin.bin'] = image('yenapin', '0.3.1');
	await assert.rejects(store.fetchRelease('0.3.0', fetcher), /does not match/);
	await assert.rejects(store.fetchRelease('0.4.0', fetcher), /no release v0\.4\.0/);
});

test('masked frames are parsed, fragments joined by the connection, oversize refused', () => {
	const mask = Buffer.from([1, 2, 3, 4]);
	const payload = Buffer.from('hello');
	const masked = Buffer.from(payload.map((b, i) => b ^ (mask[i & 3] as number)));
	const frame = Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, masked]);
	const r = parseFrame(frame, 100);
	assert.ok('frame' in r && r.frame.op === OP.text && r.frame.payload.toString() === 'hello');
	assert.deepEqual(parseFrame(Buffer.from([0x81, 0x05, 0, 0, 0, 0, 0]), 100), {close: 1002});
	assert.deepEqual(parseFrame(Buffer.concat([Buffer.from([0x82, 0x80 | 126, 0x01, 0x00]), mask]), 100), {close: 1009});
	assert.deepEqual(buildFrame(OP.binary, Buffer.alloc(3)).subarray(0, 2), Buffer.from([0x82, 3]));
	assert.equal(buildFrame(OP.binary, Buffer.alloc(300)).readUInt16BE(2), 300);
});

test('the gate limits upgrades per address and open handshakes', () => {
	let now = 0;
	const g = new RateGate(() => now);
	for (let i = 0; i < 16; i++) assert.equal(g.admit(`10.0.0.${i}`), true);
	assert.equal(g.admit('10.0.1.1'), false);
	for (let i = 0; i < 16; i++) g.release();
	for (let i = 0; i < 29; i++) {
		g.admit('10.0.0.1');
		g.release();
	}
	assert.equal(g.admit('10.0.0.1'), false);
	now = 61_000;
	assert.equal(g.admit('10.0.0.1'), true);
});

const tool: PermissionRequest = {
	kind: 'tool',
	id: 't1',
	seq: 1,
	toolName: 'Bash',
	input: {command: 'rm -rf build'},
	cwd: '/w',
	description: 'Clean the build',
	highlights: [{level: 'warn', text: 'Deletes files'}],
	defaultToNo: false,
	always: false,
	oversize: false,
};
const question: PermissionRequest = {
	kind: 'question',
	id: 'q1',
	seq: 2,
	questions: [{question: 'Which one?', header: 'Pick', multiSelect: false, options: [{label: 'A', description: 'first'}, {label: 'B', description: 'second'}]}],
};

test('asks become short cards and answers must fit the request', () => {
	assert.deepEqual(askMessage(tool), {t: 'ask', id: 't1', k: 'tool', tool: 'Bash', x: 'rm -rf build', d: 'Clean the build\nDeletes files'});
	assert.deepEqual(askMessage(question), {t: 'ask', id: 'q1', k: 'q', qs: [{q: 'Which one?', h: 'Pick', m: false, o: [{l: 'A', d: 'first'}, {l: 'B', d: 'second'}]}]});
	assert.deepEqual(decisionFor(tool, {k: 'allow'}), {kind: 'allow'});
	assert.deepEqual(decisionFor(tool, {k: 'deny'}), {kind: 'deny'});
	assert.equal(decisionFor(tool, {k: 'answers', a: {}}), undefined);
	assert.deepEqual(decisionFor(question, {k: 'answers', a: {'Which one?': 'B'}}), {kind: 'answers', answers: {'Which one?': 'B'}});
	assert.equal(decisionFor(question, {k: 'answers', a: {other: 'B'}}), undefined);
	assert.equal(decisionFor(question, {k: 'allow'}), undefined);
});

test('answers are shown without markdown marks', () => {
	assert.equal(screenText('# Title\n**bold** and `code`\n```ts\nx\n```\n\n\n\nend'), 'Title\nbold and code\nx\n\nend');
});

function fakeSession(): {s: ChatSession; emit(e: ChatEvent): void; sent: string[]; answers: [string, PermissionDecision][]} {
	const subs = new Set<(e: ChatEvent) => void>();
	const sent: string[] = [];
	const answers: [string, PermissionDecision][] = [];
	const s = {
		state: 'idle',
		title: 'Plans',
		pendingPermissions: [tool] as PermissionRequest[],
		subscribe(cb: (e: ChatEvent) => void) {
			subs.add(cb);
			return () => subs.delete(cb);
		},
		send(text: string) {
			sent.push(text);
		},
		answerPermission(id: string, d: PermissionDecision) {
			answers.push([id, d]);
			return true;
		},
		async interrupt() {},
	} as unknown as ChatSession;
	return {s, emit: e => subs.forEach(cb => cb(e)), sent, answers};
}

test('the bridge follows the chat, relays its events and takes the pin\'s messages', async () => {
	const f = fakeSession();
	const bridge = new ChatBridge(() => f.s, noopLog);
	const got: Record<string, unknown>[] = [];
	bridge.attach(m => got.push(m));
	const snap = bridge.snapshot();
	assert.deepEqual(snap[0], {t: 'chat', state: 'idle', title: 'Plans'});
	assert.equal(snap.at(-1)?.['id'], 't1');

	f.emit({type: 'sent', text: 'hello'});
	f.emit({type: 'ui', event: {kind: 'tool-use', toolUseId: 'u', name: 'Bash', input: {command: 'ls'}}});
	f.emit({type: 'ui', event: {kind: 'text', messageId: 'm', text: '**Done**'}});
	f.emit({type: 'permission-resolved', id: 't1', pending: 0});
	assert.deepEqual(got.filter(m => m['t'] === 'msg'), [{t: 'msg', r: 'u', x: 'hello'}, {t: 'msg', r: 'a', x: 'Done'}]);
	assert.ok(got.some(m => m['t'] === 'act' && String(m['x']).startsWith('Bash')));
	assert.ok(got.some(m => m['t'] === 'asked' && m['id'] === 't1'));

	assert.deepEqual(await bridge.handle({t: 'send', x: ' hi '}), []);
	assert.equal(f.sent.length, 1);
	assert.deepEqual(await bridge.handle({t: 'answer', id: 't1', k: 'allow'}), []);
	assert.deepEqual(f.answers, [['t1', {kind: 'allow'}]]);
	assert.deepEqual(await bridge.handle({t: 'answer', id: 'nope', k: 'allow'}), [{t: 'asked', id: 'nope'}]);
});

test('a message with no chat open starts one through the opener; without an opener the pin is told to start it in Yena', async () => {
	let f: ReturnType<typeof fakeSession> | undefined;
	const bridge = new ChatBridge(() => f?.s, noopLog, async () => {
		f = fakeSession();
	});
	assert.deepEqual(await bridge.handle({t: 'send', x: 'hi'}), []);
	assert.equal(f?.sent.length, 1);
	assert.deepEqual(await bridge.handle({t: 'new'}), []);
	assert.equal(f?.sent.length, 0);
	const none = new ChatBridge(() => undefined, noopLog);
	assert.deepEqual(await none.handle({t: 'new'}), [{t: 'err', x: 'Start a new chat in Yena'}]);
	const broken = new ChatBridge(() => undefined, noopLog, async () => undefined);
	assert.deepEqual(await broken.handle({t: 'send', x: 'hi'}), [{t: 'err', x: 'No chat is open in Yena'}]);
});

test('a pin sees chat text through the redactor, and one address holds at most one pairing slot', async () => {
	const {redactDeep} = await import('../src/session.js');
	const {Pairings} = await import('../src/pairing.js');
	const {ephemeral} = await import('../src/protocol.js');
	assert.deepEqual(redactDeep({t: 'msg', x: 'key sk-1', items: [{x: 'sk-1'}], n: 2}, s => s.replaceAll('sk-1', '[k]')), {t: 'msg', x: 'key [k]', items: [{x: '[k]'}], n: 2});
	const pairings = new Pairings();
	const failed: string[] = [];
	const pending = (remote: string, id = remote) => ({remote, id, ed: Buffer.alloc(32), eph: ephemeral(), at: Date.now(), finish: async () => {}, fail: (code: string) => void failed.push(`${id} ${code}`)});
	assert.equal(pairings.add(pending('1.2.3.4', 'old')), true);
	assert.equal(pairings.add(pending('1.2.3.4', 'new')), true);
	assert.deepEqual(failed, ['old replaced']);
	assert.equal(pairings.size, 1);
	for (const ip of ['5.6.7.8', '5.6.7.9', '5.6.7.10']) assert.equal(pairings.add(pending(ip)), true);
	assert.equal(pairings.add(pending('5.6.7.11')), false);
	assert.equal(pairings.add(pending('1.2.3.4', 'newer')), true);
});

test('emoji sequences become what the pin can draw', async () => {
	const {pinGlyphs} = await import('../src/glyphs.js');
	assert.equal(pinGlyphs('ok ✅ done 👍🏽'), 'ok ✅ done 👍');
	assert.equal(pinGlyphs('❤️ and ⚠️'), '❤ and ⚠');
	assert.equal(pinGlyphs('family 👨‍👩‍👧 here'), 'family 👨 here');
	assert.equal(pinGlyphs('🧑🏻‍💻 codes'), '🧑 codes');
	assert.equal(pinGlyphs('Kyiv 🇺🇦, 1️⃣ #️⃣'), 'Kyiv UA, 1 #');
	assert.equal(pinGlyphs('🏴󠁧󠁢󠁥󠁮󠁧󠁿 🏳️‍🌈'), '🏴 🏳');
	assert.equal(pinGlyphs('plain text → fine'), 'plain text → fine');
});

test('a pin asking gets the newest release: GitHub is asked at most once per window, one look at a time', async () => {
	let now = 1_000_000;
	let latestTag = 'v0.3.0';
	const asked: string[] = [];
	const files = new Map<string, Buffer>();
	const publish = (v: string) => {
		const img = image('yenapin', v);
		files.set(`https://github.com/hyenayena/yenapin/releases/download/v${v}/SHA256SUMS`, Buffer.from(`${createHash('sha256').update(img).digest('hex')}  yenapin.bin\n`));
		files.set(`https://github.com/hyenayena/yenapin/releases/download/v${v}/yenapin.bin`, img);
	};
	publish('0.3.0');
	publish('0.4.0');
	const fetcher = async (url: string) => {
		asked.push(url.replace('https://github.com/hyenayena/yenapin/releases/', ''));
		if (url.endsWith('/releases/latest')) return {ok: true, status: 200, url: `https://github.com/hyenayena/yenapin/releases/tag/${latestTag}`, bytes: async () => Buffer.alloc(0)};
		const f = files.get(url);
		return {ok: f !== undefined, status: f ? 200 : 404, bytes: async () => f ?? Buffer.alloc(0)};
	};
	const store = new FirmwareStore(await mkdtemp(path.join(os.tmpdir(), 'pinfw-')), () => now, fetcher);
	const [a, b] = await Promise.all([store.latest(), store.latest()]);
	assert.equal(a?.version, '0.3.0');
	assert.equal(b?.version, '0.3.0');
	assert.deepEqual(asked, ['latest', 'download/v0.3.0/SHA256SUMS', 'download/v0.3.0/yenapin.bin'], 'two pins at once: one look');

	latestTag = 'v0.4.0';
	asked.length = 0;
	assert.equal((await store.latest())?.version, '0.3.0', 'within the window GitHub is not asked');
	assert.deepEqual(asked, []);

	now += 10 * 60_000;
	assert.equal((await store.latest())?.version, '0.4.0');
	now += 10 * 60_000;
	asked.length = 0;
	assert.equal((await store.latest())?.version, '0.4.0');
	assert.deepEqual(asked, ['latest'], 'the same release is not downloaded again');

	latestTag = 'v0.5.0';
	now += 10 * 60_000;
	await assert.rejects(store.latest(), /no release v0\.5\.0/);
	assert.equal((await store.latest())?.version, '0.4.0', 'a failed look keeps the firmware and waits for the window');
});

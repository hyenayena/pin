import assert from 'node:assert/strict';
import {mkdtemp} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import type {CredentialAccount, CredentialCreateInput, Credentials} from '../../../src/api.js';
import {ChatBridge} from '../src/bridge.js';
import {createPinCommand} from '../src/commands.js';
import {Devices} from '../src/devices.js';
import {FirmwareStore} from '../src/firmware.js';
import {noopLog} from '../src/log.js';
import {PinLogs} from '../src/logs.js';
import {Pairings} from '../src/pairing.js';
import {b64, ephemeral, hmac, open, pairKeys, seal, sessionChannel, shared, type Channel} from '../src/protocol.js';
import {livePins, serveConnection, type Runtime} from '../src/session.js';
import type {WsConnection, WsEvents} from '../src/ws.js';

function fakeCredentials(): Credentials {
	const accounts = new Map<string, {kind: string; fields: Record<string, string>}>();
	return {
		available: () => true,
		grants: async () => [],
		list: async kind => [...accounts.entries()].filter(([, a]) => !kind || a.kind === kind).map(([name, a]) => ({name, kind: a.kind}) as CredentialAccount),
		read: async (name, field) => accounts.get(name)?.fields[field],
		write: async (name, field, value) => {
			const a = accounts.get(name);
			if (!a) throw new Error('no account');
			if (value === undefined) delete a.fields[field];
			else a.fields[field] = value;
		},
		create: async (input: CredentialCreateInput) => {
			accounts.set(input.name, {kind: input.kind, fields: {}});
			return {name: input.name, kind: input.kind} as CredentialAccount;
		},
		remove: async name => {
			accounts.delete(name);
		},
	};
}

type FakeWs = WsConnection & {texts: string[]; bins: Buffer[]; events: WsEvents; closedWith?: number};

function fakeWs(): FakeWs {
	const ws = {
		remote: '10.0.0.2',
		closed: false,
		texts: [] as string[],
		bins: [] as Buffer[],
		events: undefined as unknown as WsEvents,
		listen(e: WsEvents) {
			ws.events = e;
		},
		sendText(s: string) {
			ws.texts.push(s);
		},
		sendBinary(b: Buffer) {
			ws.bins.push(b);
		},
		close(code: number) {
			if (ws.closed) return;
			ws.closed = true;
			(ws as FakeWs).closedWith = code;
			ws.events.onClose();
		},
	};
	return ws as unknown as FakeWs;
}

async function runtime(): Promise<Runtime> {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'pin-'));
	return {devices: new Devices(fakeCredentials(), dir, noopLog), pairings: new Pairings(), bridge: new ChatBridge(() => undefined, noopLog), firmware: new FirmwareStore(dir, Date.now, async () => ({ok: false, status: 404, bytes: async () => Buffer.alloc(0)})), log: noopLog, logs: new PinLogs(dir)};
}

const runPin = async (rt: Runtime, args: string[], ctx: Parameters<ReturnType<typeof createPinCommand>['run']>[1]): Promise<void> => createPinCommand(rt).run(args, ctx);

const tick = () => new Promise(r => setTimeout(r, 5));
const last = (ws: FakeWs) => JSON.parse(ws.texts.at(-1) as string) as Record<string, unknown>;

/** The device side of PIN1, written from the spec, as the firmware does it. */
async function pairDevice(rt: Runtime, code: string, name?: string, was?: {dev: string; dk: Buffer}): Promise<{dev: string; dk: Buffer}> {
	const ws = fakeWs();
	serveConnection(ws, rt);
	const e = ephemeral();
	ws.events.onText(JSON.stringify({t: 'pair', v: 1, id: '0011223344556677', e: e.pub.toString('base64'), fw: '0.1.0', ...(was && {was: was.dev, wm: hmac(was.dk, `again:${e.pub.toString('base64')}`).toString('base64')})}));
	await tick();
	const wait = last(ws);
	assert.equal(wait['t'], 'pair-wait');
	const ey = b64(wait['e'], 32) as Buffer;
	const keys = pairKeys(shared(e, ey), code, e.pub, ey);
	ws.events.onText(JSON.stringify({t: 'pair-proof', m: hmac(keys.kd, 'device').toString('base64')}));
	const cmd = createPinCommand(rt);
	const out: string[] = [];
	await cmd.run(['pair', code.replace(/(.{4})(?=.)/g, '$1-').toLowerCase(), ...(name ? [name] : [])], {print: t => out.push(t), clear() {}, exit() {}});
	const paired = last(ws);
	assert.equal(paired['t'], 'paired');
	const dev = paired['dev'] as string;
	assert.ok(hmac(keys.ky, `yena:${dev}`).equals(b64(paired['m'], 32) as Buffer));
	return {dev, dk: Buffer.from(keys.dk)};
}

async function connect(rt: Runtime, dev: string, dk: Buffer): Promise<{ws: FakeWs; ch: Channel; recv(): Record<string, unknown>[]}> {
	const ws = fakeWs();
	serveConnection(ws, rt);
	const e = ephemeral();
	const nd = Buffer.alloc(16, 7);
	ws.events.onText(JSON.stringify({t: 'hello', v: 1, dev, e: e.pub.toString('base64'), n: nd.toString('base64')}));
	await tick();
	const h = last(ws);
	assert.equal(h['t'], 'hello');
	const ey = b64(h['e'], 32) as Buffer;
	const server = sessionChannel(shared(e, ey), dk, dev, e.pub, ey, nd, b64(h['n'], 16) as Buffer);
	const ch: Channel = {tx: server.rx, rx: server.tx, ntx: 0n, nrx: 0n};
	let seen = 0;
	return {
		ws,
		ch,
		recv() {
			const out = ws.bins.slice(seen).map(b => JSON.parse((open(ch, b) as Buffer).toString('utf8')) as Record<string, unknown>);
			seen = ws.bins.length;
			return out;
		},
	};
}

test('a pin pairs with the code it shows and then opens a sealed session', async () => {
	const rt = await runtime();
	const {dev, dk} = await pairDevice(rt, 'ABCDEFGH2345', 'desk');
	assert.match(dev, /^p[0-9a-f]{12}$/);
	assert.deepEqual((await rt.devices.list()).map(p => p.name), ['desk']);

	const c = await connect(rt, dev, dk);
	c.ws.events.onBinary(seal(c.ch, Buffer.from(JSON.stringify({t: 'auth', fw: '0.1.0'}))));
	await tick();
	const msgs = c.recv();
	assert.deepEqual(msgs[0], {t: 'ready', name: 'desk'});
	assert.equal(livePins().get('desk')?.fw, '0.1.0');

	c.ws.events.onBinary(seal(c.ch, Buffer.from(JSON.stringify({t: 'sync'}))));
	await tick();
	const sync = c.recv();
	assert.deepEqual(sync[0], {t: 'chat', state: 'none', title: ''});
	c.ws.events.onBinary(seal(c.ch, Buffer.from(JSON.stringify({t: 'send', x: 'hi'}))));
	await tick();
	assert.deepEqual(c.recv(), [{t: 'err', x: 'Start a new chat in Yena'}]);
	c.ws.close(1000);
	assert.equal(livePins().has('desk'), false);
});

test('a wrong code pairs nothing, and an unknown device is told to pair again', async () => {
	const rt = await runtime();
	const ws = fakeWs();
	serveConnection(ws, rt);
	const e = ephemeral();
	ws.events.onText(JSON.stringify({t: 'pair', v: 1, id: '0011223344556677', e: e.pub.toString('base64')}));
	await tick();
	const ey = b64(last(ws)['e'], 32) as Buffer;
	const keys = pairKeys(shared(e, ey), 'ABCDEFGH2345', e.pub, ey);
	ws.events.onText(JSON.stringify({t: 'pair-proof', m: hmac(keys.kd, 'device').toString('base64')}));
	await assert.rejects(runPin(rt, ['pair', 'ZZZZZZZZZZZZ'], {print() {}, clear() {}, exit() {}}), /No pin is waiting/);
	await assert.rejects(runPin(rt, ['pair', 'short'], {print() {}, clear() {}, exit() {}}), /12 letters/);

	const c = fakeWs();
	serveConnection(c, rt);
	c.events.onText(JSON.stringify({t: 'hello', v: 1, dev: 'p000000000000', e: e.pub.toString('base64'), n: Buffer.alloc(16).toString('base64')}));
	await tick();
	assert.deepEqual(last(c), {t: 'error', code: 'unknown-device'});
	assert.equal(c.closed, true);
});

test('pairing and forgetting are refused for an assistant', async () => {
	const rt = await runtime();
	const ctx = {print() {}, clear() {}, exit() {}, caller: 'claude', confirm: async () => true};
	await assert.rejects(runPin(rt, ['pair', 'ABCDEFGH2345'], ctx), /never for an assistant/);
	await assert.rejects(runPin(rt, ['forget', 'desk'], ctx), /never for an assistant/);
});

test('a frame that does not authenticate ends the session', async () => {
	const rt = await runtime();
	const {dev, dk} = await pairDevice(rt, 'QRSTVWXYZ012');
	const c = await connect(rt, dev, dk);
	const bad = seal(c.ch, Buffer.from(JSON.stringify({t: 'auth'})));
	bad[0] = (bad[0] as number) ^ 1;
	c.ws.events.onBinary(bad);
	await tick();
	assert.equal(c.ws.closed, true);
	assert.equal(livePins().size, 0);
});

test('text before the handshake and unknown messages are refused', async () => {
	const rt = await runtime();
	const ws = fakeWs();
	serveConnection(ws, rt);
	ws.events.onText('{"t":"send","x":"hi"}');
	assert.deepEqual(last(ws), {t: 'error', code: 'invalid'});
	assert.equal(ws.closed, true);
	const ws2 = fakeWs();
	serveConnection(ws2, rt);
	ws2.events.onBinary(Buffer.alloc(40));
	assert.equal(ws2.closed, true);
});

const ctx0 = (out: string[] = []) => ({print: (t: string) => out.push(t), clear() {}, exit() {}});
const send = (c: {ws: FakeWs; ch: Channel}, m: Record<string, unknown>): void => c.ws.events.onBinary(seal(c.ch, Buffer.from(JSON.stringify(m))));

test('yena asks for a long log, stores its parts once each and answers every part', async () => {
	const rt = await runtime();
	const {dev, dk} = await pairDevice(rt, 'ABCDEFGH2345', 'desk');

	const short = await connect(rt, dev, dk);
	send(short, {t: 'auth', fw: '0.5.0', logs: 10});
	await tick();
	assert.deepEqual(short.recv()[0], {t: 'ready', name: 'desk'});
	send(short, {t: 'logs', id: 1, boot: 3, n: 1, x: 'I (5) a: unasked\n', left: 0});
	await tick();
	assert.deepEqual(short.recv(), []);
	short.ws.close(1000);

	const c = await connect(rt, dev, dk);
	send(c, {t: 'auth', fw: '0.5.0', logs: 250});
	await tick();
	assert.deepEqual(c.recv()[0], {t: 'ready', name: 'desk', logs: true});
	send(c, {t: 'logs', id: 7, boot: 3, n: 2, x: 'I (5) a: one\nW (9) b: two\x1b[2J\n', left: 1});
	send(c, {t: 'logs', id: 7, boot: 3, n: 2, x: 'I (5) a: one\nW (9) b: two\n', left: 1});
	send(c, {t: 'logs', id: 8, boot: 4, n: 1, x: 'E (1) c: three\n', left: 0});
	send(c, {t: 'logs', id: 'x', boot: 4, n: 1, x: 'bad', left: 0});
	const sent = c.ws.bins.length;
	for (let i = 0; i < 200 && c.ws.bins.length < sent + 3; i++) await tick();
	await tick();
	assert.deepEqual(c.recv(), [{t: 'logs-ok', id: 7}, {t: 'logs-ok', id: 7}, {t: 'logs-ok', id: 8}]);
	assert.deepEqual(await rt.logs?.tail('desk', 10), ['#3 I (5) a: one', '#3 W (9) b: two[2J', '#4 E (1) c: three']);

	const out: string[] = [];
	await runPin(rt, ['logs', 'show', '--lines', '2'], ctx0(out));
	assert.deepEqual(out[0]?.split('\n'), ['#3 W (9) b: two[2J', '#4 E (1) c: three']);
	c.ws.close(1000);
});

test('the pin asking, or pin logs force, makes yena take even a short log', async () => {
	const rt = await runtime();
	const {dev, dk} = await pairDevice(rt, 'ABCDEFGH2345', 'desk');
	const ready = async (auth: Record<string, unknown>): Promise<{c: Awaited<ReturnType<typeof connect>>; m: Record<string, unknown>}> => {
		const c = await connect(rt, dev, dk);
		send(c, {t: 'auth', fw: '0.5.0', ...auth});
		await tick();
		return {c, m: c.recv()[0] as Record<string, unknown>};
	};
	assert.equal((await ready({logs: 5, push: true})).m['logs'], true);
	assert.equal((await ready({logs: 0, push: true})).m['logs'], undefined);

	const out: string[] = [];
	await runPin(rt, ['logs', 'force', '2'], ctx0(out));
	assert.match(out[0] as string, /next 2 connections/);
	assert.equal(await rt.logs?.forced('desk'), 2);
	const {c, m} = await ready({logs: 5});
	assert.equal(m['logs'], true);
	send(c, {t: 'logs', id: 1, boot: 1, n: 1, x: 'I (1) a: x\n', left: 0});
	for (let i = 0; i < 200 && !c.recv().some(m => m['t'] === 'logs-ok'); i++) await tick();
	assert.equal(await rt.logs?.forced('desk'), 1);

	await assert.rejects(runPin(rt, ['logs', 'force', 'desk', '0'], ctx0()), (e: Error & {kind?: string}) => e.kind === 'invalid');
	await assert.rejects(runPin(rt, ['logs', 'show', 'nope'], ctx0()), (e: Error & {kind?: string}) => e.kind === 'not-found');
	await assert.rejects(runPin(rt, ['logs', 'show', '--bad'], ctx0()), (e: Error & {kind?: string}) => e.kind === 'usage');
	await runPin(rt, ['forget', 'desk'], ctx0());
	assert.equal(await rt.logs?.forced('desk'), 0);
});

test('pin logs: policies and help', async () => {
	const rt = await runtime();
	const cmd = createPinCommand(rt);
	const logs = cmd.subcommands?.find(s => s.name === 'logs');
	assert.equal(logs?.agent, 'safe');
	assert.deepEqual(logs?.subcommands?.map(s => [s.name, s.agent]), [['show', 'confirm'], ['force', 'confirm']]);
	let shown: string[] | undefined;
	await runPin(rt, ['logs'], {...ctx0(), showHelp: (p?: string[]) => void (shown = p)});
	assert.deepEqual(shown, ['logs']);
});

test('pin debug reaches the pin at its next connections until it reports the mode', async () => {
	const rt = await runtime();
	const {dev, dk} = await pairDevice(rt, 'ABCDEFGH2345', 'desk');
	const ready = async (auth: Record<string, unknown>): Promise<Record<string, unknown>> => {
		const c = await connect(rt, dev, dk);
		send(c, {t: 'auth', fw: '0.5.1', ...auth});
		await tick();
		return c.recv()[0] as Record<string, unknown>;
	};
	assert.deepEqual(await ready({debug: false}), {t: 'ready', name: 'desk'});

	const out: string[] = [];
	await runPin(rt, ['debug', 'on'], ctx0(out));
	assert.match(out[0] as string, /turns debug mode on when it connects next/);
	assert.equal((await ready({}))['debug'], true);
	assert.equal((await ready({debug: false}))['debug'], true);
	assert.deepEqual(await ready({debug: true}), {t: 'ready', name: 'desk'});
	assert.equal((await rt.devices.list())[0]?.meta?.wantDebug, undefined);

	await runPin(rt, ['debug', 'on', 'desk'], ctx0(out));
	assert.match(out.at(-1) as string, /already on/);
	await assert.rejects(runPin(rt, ['debug', 'maybe'], ctx0()), (e: Error & {kind?: string}) => e.kind === 'usage');
	await assert.rejects(runPin(rt, ['debug', 'off', 'nope'], ctx0()), (e: Error & {kind?: string}) => e.kind === 'not-found');
	assert.equal(createPinCommand(rt).subcommands?.find(s => s.name === 'debug')?.agent, 'confirm');
});

test('a pin that can talk learns the voice mode, sends audio frames and hears the answer; an older one does not', async () => {
	const rt = await runtime();
	const {dev, dk} = await pairDevice(rt, 'ABCDEFGH2345', 'desk');
	const heard: Buffer[] = [];
	const service = {
		status: async () => ({hear: {ready: true}, speak: {ready: true}}),
		transcribe: async (pcm: Buffer) => (heard.push(pcm), 'так'),
		async *speak() {},
		warm: async () => undefined,
	};
	rt.voice = async () => ({service, spoken: () => ({push: () => [], end: () => []}), reason: () => undefined});

	const old = await connect(rt, dev, dk);
	send(old, {t: 'auth', fw: '0.5.0'});
	await tick();
	assert.equal(old.recv().some(m => m['t'] === 'voice'), false);
	old.ws.close(1000);

	const c = await connect(rt, dev, dk);
	send(c, {t: 'auth', fw: '0.6.0', voice: true});
	await tick();
	assert.deepEqual(c.recv().slice(0, 2), [{t: 'ready', name: 'desk'}, {t: 'voice', mode: 'on'}]);
	send(c, {t: 'rec', on: true, answer: true});
	c.ws.events.onBinary(seal(c.ch, Buffer.from([1, 0, 5, 6])));
	c.ws.events.onBinary(seal(c.ch, Buffer.from([1, 0, 7, 8])));
	send(c, {t: 'rec', on: false});
	await tick();
	assert.deepEqual(heard, [Buffer.from([5, 6, 7, 8])]);
	assert.deepEqual(c.recv(), [{t: 'heard', x: 'так'}]);
	c.ws.close(1000);
});

test('a paired pin pairs again under its name; the old key works until the new one is used', async () => {
	const rt = await runtime();
	const auth = async (c: {ws: FakeWs; ch: Channel}) => {
		c.ws.events.onBinary(seal(c.ch, Buffer.from(JSON.stringify({t: 'auth', fw: '0.1.0'}))));
		await tick();
	};
	const names = async () => (await rt.devices.list()).map(p => p.name);
	const first = await pairDevice(rt, 'ABCDEFGH2345', 'desk');
	const second = await pairDevice(rt, 'BCDEFGH23456', undefined, first);
	assert.deepEqual(await names(), ['desk']);
	await auth(await connect(rt, first.dev, first.dk));
	const c = await connect(rt, second.dev, second.dk);
	await auth(c);
	assert.equal(c.recv()[0]?.['name'], 'desk');
	assert.equal(await rt.devices.byDevice(first.dev), undefined);
	// a wrong proof of the old key is only a new pin; naming a paired one replaces it
	await pairDevice(rt, 'CDEFGH234567', undefined, {dev: second.dev, dk: first.dk});
	assert.deepEqual(await names(), ['desk', 'pin']);
	const third = await pairDevice(rt, 'DEFGH2345678', 'pin');
	assert.deepEqual(await names(), ['desk', 'pin']);
	assert.equal((await rt.devices.byDevice(third.dev))?.name, 'pin');
	// a known pin under a new name leaves no second entry
	await pairDevice(rt, 'EFGH23456789', 'hall', third);
	assert.deepEqual(await names(), ['desk', 'hall']);
});

test('a key that cannot be read now does not make a pin unknown', async () => {
	const rt = await runtime();
	const creds = fakeCredentials();
	const dir = await mkdtemp(path.join(os.tmpdir(), 'pin-'));
	rt.devices = new Devices(creds, dir, noopLog);
	const {dev} = await pairDevice(rt, 'ABCDEFGH2345', 'desk');
	rt.devices = new Devices({...creds, read: async () => Promise.reject(new Error('locked'))}, dir, noopLog);
	const ws = fakeWs();
	serveConnection(ws, rt);
	ws.events.onText(JSON.stringify({t: 'hello', v: 1, dev, e: ephemeral().pub.toString('base64'), n: Buffer.alloc(16).toString('base64')}));
	await tick();
	assert.equal(last(ws)['code'], 'unavailable');
});

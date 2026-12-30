import type {Command, CommandContext, StyledBlock} from '../../../src/api.js';
import {commandError, line, printStyled, sanitizeText, span, table} from './deps/core.js';
import {webStatus} from './deps/web.js';
import {LIMITS} from './config.js';
import {DevicesError, type PinMeta} from './devices.js';
import {newDeviceId, normalizeCode} from './protocol.js';
import {EMOTION_LIMITS} from './emotions.js';
import {livePins, sendEmotions, type Runtime} from './session.js';

const clip = (s: string, n = 200): string => sanitizeText(s, n);

const failed = (e: unknown): Error => commandError(e instanceof DevicesError ? 'invalid' : 'failed', clip(e instanceof Error ? e.message : 'failed'));

function userOnly(ctx: CommandContext, what: string): void {
	if (ctx.caller !== undefined || ctx.confirm !== undefined) throw commandError('failed', `"pin ${what}" is only for you to run in the console, never for an assistant`);
}

async function status(rt: Runtime, ctx: CommandContext): Promise<void> {
	const blocks: StyledBlock[] = [];
	const s = webStatus();
	const server = ctx.headless ? 'not running in this process' : s.state === 'running' ? `listening at /pin on the web server (port ${s.port})` : `the web server is ${s.state}`;
	blocks.push(line(span('Server    ', {tone: 'muted'}), span(server, {tone: s.state === 'running' ? 'ok' : 'warn'})));
	const fw = await rt.firmware.current();
	const checked = rt.firmware.checkedAt;
	const when = checked === undefined ? 'GitHub not asked yet' : `GitHub asked ${new Date(checked).toISOString().slice(11, 16)} UTC`;
	blocks.push(line(span('Firmware  ', {tone: 'muted'}), fw ? `yenapin ${fw.version} (${Math.round(fw.size / 1024)} KiB, sha256 ${fw.sha256.slice(0, 12)}…)` : span('none yet', {tone: 'muted'}), span(` · ${when}; a pin gets the newest release when it asks`, {tone: 'muted'})));
	const waiting = rt.pairings.size;
	if (waiting > 0) blocks.push(line(span('Pairing   ', {tone: 'muted'}), `${waiting} pin${waiting === 1 ? '' : 's'} waiting: pin pair <code shown on the pin>`));
	let pins;
	try {
		pins = await rt.devices.list();
	} catch (e) {
		blocks.push(line(span(clip((e as Error).message), {tone: 'warn'})));
		return printStyled(ctx, blocks);
	}
	if (pins.length === 0) {
		blocks.push(line(span('No pins yet. Point a pin at this server; it shows a code: pin pair <code>', {tone: 'muted'})));
		return printStyled(ctx, blocks);
	}
	const online = livePins();
	const rows = pins.map(p => {
		const l = online.get(p.name);
		return [span(p.name, {bold: true}), span(l ? 'online' : 'offline', {tone: l ? 'ok' : 'muted'}), clip(l?.fw || p.meta?.fw || '', 20), debugState(p.meta), clip(p.meta?.lastSeen ?? '', 32), clip(p.meta?.pairedAt ?? '', 32)];
	});
	blocks.push(table(rows, {head: ['Pin', 'State', 'Firmware', 'Debug', 'Last seen', 'Paired'], flex: 4}));
	printStyled(ctx, blocks);
}

async function pair(rt: Runtime, ctx: CommandContext, codeWord: string | undefined, nameWord: string | undefined): Promise<void> {
	userOnly(ctx, 'pair');
	if (!codeWord) throw commandError('usage', 'Usage: pin pair <code> [name]');
	const code = normalizeCode(codeWord);
	if (!code) throw commandError('invalid', 'A pairing code is 12 letters and digits, as the pin shows it');
	const found = rt.pairings.match(code);
	if (!found) throw commandError('not-found', 'No pin is waiting with this code (it is valid 10 minutes; the pin shows a fresh one after that)');
	try {
		// A pin yena knows keeps its name; naming a paired pin puts this one in its place (it lost its key, or is another).
		const known = nameWord ?? found.pending.was;
		const again = known !== undefined && (await rt.devices.list()).some(p => p.name === known);
		const name = again ? known : await rt.devices.freeName(nameWord);
		const dev = newDeviceId();
		if (again) await rt.devices.replace(name, dev, found.keys.dk);
		else await rt.devices.add(name, dev, found.keys.dk);
		if (found.pending.was !== undefined && found.pending.was !== name) await rt.devices.remove(found.pending.was);
		await rt.logs?.reset(name);
		await found.pending.finish(dev, found.keys, name);
		rt.log.info('pin paired', {pin: name, again});
		ctx.print(`✓ Paired${again ? ' again' : ''}: ${name}. The pin connects now.`);
	} catch (e) {
		found.pending.fail('failed');
		throw failed(e);
	} finally {
		found.keys.kd.fill(0);
		found.keys.ky.fill(0);
		found.keys.dk.fill(0);
	}
}

async function forget(rt: Runtime, ctx: CommandContext, name: string | undefined): Promise<void> {
	userOnly(ctx, 'forget');
	if (!name) throw commandError('usage', 'Usage: pin forget <name>');
	livePins().get(name)?.close();
	let removed;
	try {
		removed = await rt.devices.remove(name);
	} catch (e) {
		throw failed(e);
	}
	if (!removed) throw commandError('not-found', `There is no pin "${clip(name, 32)}"`);
	await rt.logs?.reset(name).catch(err => rt.log.warn('pin log state not reset', {err}));
	rt.log.info('pin forgotten', {pin: name});
	ctx.print(`✓ Forgot ${name}. It pairs again with a new code.`);
}

/** The emotions as the pin gets them: which read, which do not, and sending them or playing one on online pins. */
async function emotionsCmd(rt: Runtime, ctx: CommandContext, what: string | undefined, name: string | undefined): Promise<void> {
	if (!rt.emotions) throw commandError('failed', 'Emotions are not available in this process');
	const {emotions, broken} = await rt.emotions.list();
	if (what === 'send') {
		const pins = await sendEmotions(rt);
		return ctx.print(pins ? `✓ Sent ${emotions.length} emotions to ${pins} pin${pins === 1 ? '' : 's'}` : 'No pin is online; a pin gets them when it connects');
	}
	if (what === 'play') {
		if (!name || !emotions.some(e => e.name === name)) throw commandError('not-found', `There is no emotion "${clip(name ?? '', 32)}" that reads`);
		await sendEmotions(rt);
		let pins = 0;
		for (const p of livePins().values()) {
			p.send({t: 'emote', name});
			pins++;
		}
		return ctx.print(pins ? `✓ Playing ${name} on ${pins} pin${pins === 1 ? '' : 's'}` : 'No pin is online');
	}
	if (what !== undefined) throw commandError('usage', 'Usage: pin emotions [send|play <name>]');
	const blocks: StyledBlock[] = [
		line(span(`${emotions.length} of at most ${EMOTION_LIMITS.emotions} emotions: `, {tone: 'muted'}), emotions.map(e => e.name).join(', ') || span('none', {tone: 'muted'})),
	];
	blocks.push(line(span('Folder: ', {tone: 'muted'}), clip(rt.emotions.dir, 300)));
	if (broken.length) blocks.push(line(span('Not read (fix or remove): ', {tone: 'warn'}), clip(broken.join(', '), 600)));
	printStyled(ctx, blocks);
}

const onOff = (b: boolean | undefined): string => (b === undefined ? '?' : b ? 'on' : 'off');

/** The debug mode a pin reported, and the one it gets at its next connection. */
function debugState(meta: PinMeta | undefined): string {
	if (meta?.wantDebug === undefined) return meta?.debug === undefined ? '' : onOff(meta.debug);
	return `${onOff(meta.debug)} → ${onOff(meta.wantDebug)} next`;
}

/** Switches a pin's debug mode (the late-frame and timing lines in its log) at its next connection. */
async function debugCmd(rt: Runtime, ctx: CommandContext, args: string[]): Promise<void> {
	const [mode, name, ...extra] = args;
	if ((mode !== 'on' && mode !== 'off') || extra.length) throw commandError('usage', 'Usage: pin debug <on|off> [name]');
	const pin = await onePin(rt, name);
	const on = mode === 'on';
	try {
		await rt.devices.setDebug(pin, on);
	} catch (e) {
		throw failed(e);
	}
	rt.log.info('pin debug mode set', {pin, debug: on});
	const meta = (await rt.devices.list()).find(p => p.name === pin)?.meta;
	if (meta?.wantDebug === undefined) return ctx.print(`${pin}'s debug mode is already ${mode}`);
	ctx.print(`✓ ${pin} turns debug mode ${mode} when it connects next${livePins().has(pin) ? ' (it is online now: after its next wake or reconnect)' : ''}`);
}

/** The pin a command means: the one named, or the only paired pin. */
async function onePin(rt: Runtime, name: string | undefined): Promise<string> {
	const pins = (await rt.devices.list().catch(e => Promise.reject(failed(e)))).map(p => p.name);
	if (name !== undefined) {
		if (!pins.includes(name)) throw commandError('not-found', `There is no pin "${clip(name, 32)}"`);
		return name;
	}
	if (pins.length === 1) return pins[0] as string;
	throw commandError('usage', pins.length ? `Name the pin: ${pins.join(', ')}` : 'No pins are paired');
}

const whole = (word: string, max: number, what: string): number => {
	const n = /^\d{1,6}$/.test(word) ? Number(word) : NaN;
	if (!(n >= 1 && n <= max)) throw commandError('invalid', `${what} is a whole number from 1 to ${max}`);
	return n;
};

/** The pin's log yena took: the last lines, or the next transfers made mandatory. */
async function logsCmd(rt: Runtime, ctx: CommandContext, args: string[]): Promise<void> {
	const logs = rt.logs;
	if (!logs) throw commandError('failed', 'Pin logs are not available in this process');
	const [what, ...rest] = args;
	if (what === undefined) return ctx.showHelp ? ctx.showHelp(['logs']) : ctx.print('pin logs show|force');
	if (what === 'show') {
		let lines: number = LIMITS.logShow;
		const words: string[] = [];
		for (let i = 0; i < rest.length; i++) {
			const w = rest[i] as string;
			if (w === '--lines' || w === '-n') {
				const v = rest[++i];
				if (v === undefined) throw commandError('usage', 'Usage: pin logs show [name] [--lines <n>]');
				lines = whole(v, LIMITS.logShowMax, '--lines');
			} else if (w.startsWith('-')) throw commandError('usage', `Unknown option ${clip(w, 32)}. Usage: pin logs show [name] [--lines <n>]`);
			else words.push(w);
		}
		if (words.length > 1) throw commandError('usage', 'Usage: pin logs show [name] [--lines <n>]');
		const name = await onePin(rt, words[0]);
		const out = await logs.tail(name, lines);
		if (!out.length) return ctx.print(`No log of ${name} yet. It comes when the pin holds more than ${LIMITS.logLines} lines or asks; pin logs force ${name} takes it at the next connection`);
		return ctx.print(out.map(l => clip(l, 400)).join('\n'));
	}
	if (what === 'force') {
		if (rest.length > 2) throw commandError('usage', 'Usage: pin logs force [name] [count]');
		let name: string | undefined = rest[0];
		let word: string | undefined = rest[1];
		if (rest.length === 1 && /^\d+$/.test(rest[0] as string)) [name, word] = [undefined, rest[0]];
		const pin = await onePin(rt, name);
		const times = word === undefined ? LIMITS.logForce : whole(word, LIMITS.logForceMax, 'The count');
		await logs.force(pin, times);
		rt.log.info('pin log forced', {pin, times});
		const online = livePins().has(pin);
		return ctx.print(`✓ yena takes ${pin}'s log at the next ${times} connection${times === 1 ? '' : 's'}${online ? ' (it is online now: the first comes when it connects again)' : ''}`);
	}
	throw commandError('usage', `Unknown subcommand "${clip(what, 32)}". Usage: pin logs show|force`);
}

export function createPinCommand(rt: Runtime): Command {
	return {
		name: 'pin',
		description: 'The pin: a round touch screen that talks with the chat and answers its questions',
		usage: 'pin <subcommand>',
		args: [{name: 'subcommand', description: 'What to do; see the subcommands'}],
		// Runs in the background service when one runs: the /pin endpoint and the live pins are there.
		service: true,
		agent: 'safe',
		subcommands: [
			{name: 'status', usage: 'pin status', description: 'The endpoint, the firmware yena hands out, and the paired pins', agent: 'safe'},
			{
				name: 'pair',
				usage: 'pin pair <code> [name]',
				description: 'Pair the pin that shows this code; the pin may then answer questions and permissions as you',
				agent: 'deny',
				args: [
					{name: 'code', description: 'The 12-character code on the pin (dashes and case do not matter)'},
					{name: 'name', description: 'A name for the pin (default pin, pin2, …)'},
				],
			},
			{name: 'forget', usage: 'pin forget <name>', description: 'Unpair a pin and drop its key', agent: 'deny', args: [{name: 'name', description: 'The pin'}]},
			{
				name: 'emotions',
				usage: 'pin emotions [action] [name]',
				description: 'The eyes\' emotions that read; send them to online pins again, or play one',
				agent: 'safe',
				args: [
					{name: 'action', description: 'send, or play'},
					{name: 'name', description: 'The emotion to play'},
				],
			},
			{
				name: 'debug',
				usage: 'pin debug <mode> [name]',
				description: 'Turn a pin\'s debug mode on or off when it connects next',
				agent: 'confirm',
				args: [
					{name: 'mode', description: 'on or off'},
					{name: 'name', description: 'The pin (default: the only paired one)'},
				],
				notes: ['Debug mode adds late-frame (jank) and timing (perf) lines to the pin\'s log and a frame counter on its screen.'],
			},
			{
				name: 'logs',
				usage: 'pin logs <subcommand>',
				description: 'The pin\'s own log that yena took from it',
				agent: 'safe',
				args: [{name: 'subcommand', description: 'show or force'}],
				subcommands: [
					{
						name: 'show',
						usage: 'pin logs show [name] [--lines <n>]',
						description: 'The last lines of a pin\'s log',
						agent: 'confirm',
						args: [{name: 'name', description: 'The pin (default: the only paired one)'}],
						options: [{name: '--lines', aliases: ['-n'], value: '<n>', description: `How many lines (default ${LIMITS.logShow})`}],
					},
					{
						name: 'force',
						usage: 'pin logs force [name] [count]',
						description: 'Take a pin\'s log at its next connections, however short',
						agent: 'confirm',
						args: [
							{name: 'name', description: 'The pin (default: the only paired one)'},
							{name: 'count', description: `How many connections (default ${LIMITS.logForce})`},
						],
					},
				],
			},
		],
		run: async (args, ctx) => {
			const [sub, ...rest] = args;
			switch (sub ?? 'status') {
				case 'status':
					return status(rt, ctx);
				case 'pair':
					return pair(rt, ctx, rest[0], rest[1]);
				case 'forget':
					return forget(rt, ctx, rest[0]);
				case 'emotions':
					return emotionsCmd(rt, ctx, rest[0], rest[1]);
				case 'debug':
					return debugCmd(rt, ctx, rest);
				case 'logs':
					return logsCmd(rt, ctx, rest);
				default:
					throw commandError('usage', `Unknown subcommand "${clip(sub, 32)}". Usage: pin status|pair|forget|emotions|debug|logs`);
			}
		},
	};
}

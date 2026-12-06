import type {Command, CommandContext, StyledBlock} from '../../../src/api.js';
import {commandError, line, printStyled, sanitizeText, span, table} from './deps/core.js';
import {webStatus} from './deps/web.js';
import {DevicesError} from './devices.js';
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
		return [span(p.name, {bold: true}), span(l ? 'online' : 'offline', {tone: l ? 'ok' : 'muted'}), clip(l?.fw || p.meta?.fw || '', 20), clip(p.meta?.lastSeen ?? '', 32), clip(p.meta?.pairedAt ?? '', 32)];
	});
	blocks.push(table(rows, {head: ['Pin', 'State', 'Firmware', 'Last seen', 'Paired'], flex: 3}));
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
		const name = await rt.devices.freeName(nameWord);
		const dev = newDeviceId();
		await rt.devices.add(name, dev, found.keys.dk);
		await found.pending.finish(dev, found.keys, name);
		rt.log.info('pin paired', {pin: name});
		ctx.print(`✓ Paired: ${name}. The pin connects now.`);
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
				usage: 'pin emotions [send|play <name>]',
				description: 'The eyes\' emotions: which files read and which do not; send them to online pins again, or play one there',
				agent: 'safe',
				args: [
					{name: 'action', description: 'send, or play'},
					{name: 'name', description: 'The emotion to play'},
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
				default:
					throw commandError('usage', `Unknown subcommand "${clip(sub, 32)}". Usage: pin status|pair|forget|emotions`);
			}
		},
	};
}

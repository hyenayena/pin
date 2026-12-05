import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {registerRoute, type WebRequest, type WebResponse} from './deps/web.js';
import {EmotionError, type Emotions} from './emotions.js';
import {emotionMessages, livePins, type Runtime} from './session.js';

/** The emotion editor: /pin/eyes (signed-in like every page) and its API under /pin/emotions. */

const WEB = new URL('../web/', import.meta.url);
const FILES: Record<string, string> = {
	eyes: 'text/html; charset=utf-8',
	'eyes.js': 'text/javascript; charset=utf-8',
	'eyes.css': 'text/css; charset=utf-8',
};

const json = (status: number, body: unknown): WebResponse => ({status, type: 'application/json; charset=utf-8', body: JSON.stringify(body)});

function bodyOf(req: WebRequest): unknown {
	try {
		return JSON.parse(Buffer.from(req.body).toString('utf8'));
	} catch {
		throw new EmotionError('The body is not JSON');
	}
}

const fail = (rt: Runtime, err: unknown): WebResponse => {
	if (err instanceof EmotionError) return json(400, {error: err.message});
	rt.log.warn('pin emotions request failed', {err});
	return json(500, {error: 'Failed'});
};

/** Sends the emotions again to every online pin (after a save or a delete). */
async function broadcast(rt: Runtime): Promise<void> {
	const msgs = await emotionMessages(rt);
	for (const p of livePins().values()) for (const m of msgs) p.send(m);
}

export function registerEyesPages(rt: Runtime, emotions: Emotions): void {
	for (const [endpoint, type] of Object.entries(FILES)) {
		registerRoute({
			module: 'pin',
			endpoint,
			methods: ['GET'],
			handle: async () => ({status: 200, type, body: await readFile(fileURLToPath(new URL(endpoint === 'eyes' ? 'eyes.html' : endpoint, WEB)))}),
		});
	}
	registerRoute({
		module: 'pin',
		endpoint: 'emotions',
		methods: ['GET'],
		handle: async () => {
			try {
				const {emotions: list, broken} = await emotions.list();
				return json(200, {emotions: list, broken, pins: [...livePins().keys()]});
			} catch (err) {
				return fail(rt, err);
			}
		},
	});
	registerRoute({
		module: 'pin',
		endpoint: 'emotions/save',
		methods: ['POST'],
		maxBodyBytes: 32 * 1024,
		handle: async req => {
			try {
				const e = await emotions.save(bodyOf(req));
				rt.log.info('pin emotion saved', {emotion: e.name, keys: e.keys.length});
				await broadcast(rt);
				return json(200, {emotion: e});
			} catch (err) {
				return fail(rt, err);
			}
		},
	});
	registerRoute({
		module: 'pin',
		endpoint: 'emotions/delete',
		methods: ['POST'],
		maxBodyBytes: 1024,
		handle: async req => {
			try {
				const b = bodyOf(req) as {name?: unknown};
				const removed = await emotions.remove(typeof b?.name === 'string' ? b.name : '');
				if (removed) rt.log.info('pin emotion deleted', {emotion: b.name});
				await broadcast(rt);
				return json(200, {removed});
			} catch (err) {
				return fail(rt, err);
			}
		},
	});
	registerRoute({
		module: 'pin',
		endpoint: 'emotions/play',
		methods: ['POST'],
		maxBodyBytes: 1024,
		handle: async req => {
			try {
				const b = bodyOf(req) as {name?: unknown};
				const name = typeof b?.name === 'string' ? b.name : '';
				const {emotions: list} = await emotions.list();
				if (!list.some(e => e.name === name)) throw new EmotionError('There is no such emotion');
				let pins = 0;
				for (const p of livePins().values()) {
					p.send({t: 'emote', name});
					pins++;
				}
				return json(200, {pins});
			} catch (err) {
				return fail(rt, err);
			}
		},
	});
}

import type {ModulePlugin} from '../../../src/api.js';
import {ChatBridge} from './bridge.js';
import {createPinCommand} from './commands.js';
import {LIMITS, PIN_PATH} from './config.js';
import {chatProvider, currentChat, newHostChat} from './deps/chat.js';
import {loadVoice} from './deps/voice.js';
import {clientAddress, registerRoute} from './deps/web.js';
import {Devices} from './devices.js';
import {Emotions} from './emotions.js';
import {registerEyesPages} from './eyes-web.js';
import {FirmwareStore} from './firmware.js';
import {noopLog} from './log.js';
import {PinLogs} from './logs.js';
import {Pairings} from './pairing.js';
import {livePins, serveConnection, type Runtime} from './session.js';
import {acceptUpgrade, checkUpgrade, refuseUpgrade, WsConnection} from './ws.js';
import {RateGate} from './rate.js';

const plugin: ModulePlugin = host => {
	const log = (host.log ?? noopLog).child('pin');
	if (!host.server) throw new Error('pin 0.11 needs a host with its own web server (yenapi)');
	const emotions = new Emotions(host.dataDir);
	const rt: Runtime = {
		emotions,
		devices: new Devices(host.credentials, host.dataDir, log),
		pairings: new Pairings(),
		bridge: new ChatBridge(() => currentChat()?.session, log, () => newHostChat('user')),
		firmware: new FirmwareStore(host.dataDir),
		logs: new PinLogs(host.dataDir),
		log,
		voice: loadVoice,
		redact: text => {
			const c = currentChat();
			const own = c ? chatProvider(c.providerId)?.redact : undefined;
			const once = own ? own(text) : text;
			return log.redact ? log.redact(once) : once;
		},
	};
	const gate = new RateGate();
	let started = false;
	let sweep: NodeJS.Timeout | undefined;
	host.server.registerUpgrade(PIN_PATH, (req, socket, head) => {
		const ip = clientAddress(req) ?? 'unknown';
		const status = checkUpgrade(req);
		if (status !== 0) return refuseUpgrade(socket, status);
		if (!gate.admit(ip)) return refuseUpgrade(socket, 429);
		if (!started) {
			started = true;
			rt.bridge.start();
			sweep = setInterval(() => rt.pairings.sweep(), 30_000);
			sweep.unref();
		}
		acceptUpgrade(req, socket);
		const ws = new WsConnection(socket, ip, head);
		let counted = true;
		const release = (): void => {
			if (counted) gate.release();
			counted = false;
		};
		serveConnection(ws, rt, release);
		socket.once('close', release);
	});
	const unfw = registerRoute({
		module: 'pin',
		endpoint: 'fw',
		methods: ['GET'],
		prefix: true,
		public: true,
		handle: req => {
			const bytes = req.rest.length === 1 ? rt.firmware.download(req.rest[0]) : undefined;
			if (!bytes) return {status: 404, body: 'Not found'};
			log.info('pin firmware served', {bytes: bytes.length});
			return {status: 200, type: 'application/octet-stream', body: bytes};
		},
	});
	const unpages = registerEyesPages(rt, emotions);
	// A reload (mod reload): the pins of this copy are let go (they connect again), its routes leave web, its timers stop.
	host.onDispose?.(() => {
		for (const off of [unfw, ...unpages]) off();
		rt.bridge.stop();
		if (sweep) clearInterval(sweep);
		for (const p of [...livePins().values()]) p.close();
	});
	log.debug('plugin loaded', {limit: LIMITS.pins});
	return [createPinCommand(rt)];
};

export default plugin;

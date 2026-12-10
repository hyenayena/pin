/** A small RFC 6455 server side for /pin: masked client frames, text and binary messages, no fragmentation or extensions. */
import {createHash} from 'node:crypto';
import type {Duplex} from 'node:stream';
import {LIMITS, PIN_PATH} from './config.js';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const OP = {continuation: 0, text: 1, binary: 2, close: 8, ping: 9, pong: 10} as const;

export type Frame = {op: number; fin: boolean; payload: Buffer};
export type ParseResult = {frame: Frame; used: number} | {need: true} | {close: number};

export function parseFrame(buf: Buffer, maxPayload: number): ParseResult {
	if (buf.length < 2) return {need: true};
	const b0 = buf[0] as number;
	const b1 = buf[1] as number;
	const fin = (b0 & 0x80) !== 0;
	const op = b0 & 0x0f;
	let len = b1 & 0x7f;
	let at = 2;
	if ((b0 & 0x70) !== 0 || (b1 & 0x80) === 0) return {close: 1002};
	if (![OP.continuation, OP.text, OP.binary, OP.close, OP.ping, OP.pong].includes(op as 1)) return {close: 1002};
	if (op >= 8 && (len > 125 || !fin)) return {close: 1002};
	if (len === 126) {
		if (buf.length < 4) return {need: true};
		len = buf.readUInt16BE(2);
		at = 4;
	} else if (len === 127) {
		if (buf.length < 10) return {need: true};
		const big = buf.readBigUInt64BE(2);
		if (big > BigInt(maxPayload)) return {close: 1009};
		len = Number(big);
		at = 10;
	}
	if (len > maxPayload) return {close: 1009};
	if (buf.length < at + 4 + len) return {need: true};
	const mask = buf.subarray(at, at + 4);
	const payload = Buffer.from(buf.subarray(at + 4, at + 4 + len));
	for (let i = 0; i < payload.length; i++) payload[i] = (payload[i] as number) ^ (mask[i & 3] as number);
	return {frame: {op, fin, payload}, used: at + 4 + len};
}

export function buildFrame(op: number, payload: Uint8Array): Buffer {
	const len = payload.length;
	let head: Buffer;
	if (len < 126) head = Buffer.from([0x80 | op, len]);
	else if (len < 65_536) {
		head = Buffer.alloc(4);
		head[0] = 0x80 | op;
		head[1] = 126;
		head.writeUInt16BE(len, 2);
	} else {
		head = Buffer.alloc(10);
		head[0] = 0x80 | op;
		head[1] = 127;
		head.writeBigUInt64BE(BigInt(len), 2);
	}
	return Buffer.concat([head, payload]);
}

export type WsEvents = {onText(s: string): void; onBinary(b: Buffer): void; onClose(): void};

/** One upgraded socket with pings, a silence timeout and a bounded send queue. */
export class WsConnection {
	readonly #socket: Duplex;
	#buf: Buffer = Buffer.alloc(0);
	#closed = false;
	#events: WsEvents | undefined;
	#lastSeen = Date.now();
	#fragOp = 0;
	#frag: Buffer[] = [];
	#fragBytes = 0;
	readonly #timer: NodeJS.Timeout;
	readonly remote: string;

	constructor(socket: Duplex, remote: string, head: Buffer) {
		this.#socket = socket;
		this.remote = remote;
		socket.on('data', (d: Buffer) => this.#data(d));
		socket.on('close', () => this.#finish());
		socket.on('error', () => this.#finish());
		this.#timer = setInterval(() => {
			if (Date.now() - this.#lastSeen > LIMITS.silenceMs) this.close(1001);
			else this.#write(OP.ping, Buffer.alloc(0));
		}, LIMITS.pingMs);
		this.#timer.unref();
		if (head.length > 0) this.#data(head);
	}

	listen(events: WsEvents): void {
		this.#events = events;
	}

	get closed(): boolean {
		return this.#closed;
	}

	#data(d: Buffer): void {
		if (this.#closed) return;
		this.#lastSeen = Date.now();
		this.#buf = this.#buf.length === 0 ? d : Buffer.concat([this.#buf, d]);
		for (;;) {
			const r = parseFrame(this.#buf, LIMITS.frameBytes);
			if ('need' in r) return;
			if ('close' in r) return this.close(r.close);
			this.#buf = this.#buf.subarray(r.used);
			const {op, fin, payload} = r.frame;
			if (op === OP.text || op === OP.binary || op === OP.continuation) {
				if ((op === OP.continuation) !== (this.#fragOp !== 0)) return this.close(1002);
				if (op !== OP.continuation) this.#fragOp = op;
				this.#frag.push(payload);
				this.#fragBytes += payload.length;
				if (this.#fragBytes > LIMITS.frameBytes) return this.close(1009);
				if (!fin) continue;
				const whole = this.#frag.length === 1 ? (this.#frag[0] as Buffer) : Buffer.concat(this.#frag);
				const kind = this.#fragOp;
				this.#fragOp = 0;
				this.#frag = [];
				this.#fragBytes = 0;
				if (kind === OP.text) this.#events?.onText(whole.toString('utf8'));
				else this.#events?.onBinary(whole);
			} else if (op === OP.ping) this.#write(OP.pong, payload);
			else if (op === OP.close) return this.close(1000);
			if (this.#closed) return;
		}
	}

	#write(op: number, payload: Uint8Array): void {
		if (this.#closed || this.#socket.destroyed) return;
		if (this.#socket.writableLength > LIMITS.sendQueueBytes) {
			this.close(1008);
			return;
		}
		this.#socket.write(buildFrame(op, payload));
	}

	sendText(s: string): void {
		this.#write(OP.text, Buffer.from(s, 'utf8'));
	}

	sendBinary(b: Buffer): void {
		this.#write(OP.binary, b);
	}

	close(code: number): void {
		if (this.#closed) return;
		const b = Buffer.alloc(2);
		b.writeUInt16BE(code, 0);
		if (!this.#socket.destroyed) this.#socket.write(buildFrame(OP.close, b));
		this.#finish();
		const s = this.#socket;
		s.end();
		setTimeout(() => s.destroy(), 2000).unref();
	}

	#finish(): void {
		if (this.#closed) return;
		this.#closed = true;
		clearInterval(this.#timer);
		this.#events?.onClose();
	}
}

/** An upgrade request as the host's server hands it over. */
export type UpgradeRequest = {method?: string; url?: string; headers: Readonly<Record<string, string | string[] | undefined>>; socket: {remoteAddress?: string}};

const header = (req: UpgradeRequest, name: string): string | undefined => {
	const v = req.headers[name];
	return Array.isArray(v) ? v.join(', ') : v;
};

/** The status an upgrade request is refused with, or 0 when it may become a WebSocket. */
export function checkUpgrade(req: UpgradeRequest): number {
	if (req.method !== 'GET' || req.url !== PIN_PATH) return 404;
	if (header(req, 'origin') !== undefined) return 403;
	const key = header(req, 'sec-websocket-key');
	const valid =
		(header(req, 'upgrade') ?? '').toLowerCase() === 'websocket' &&
		(header(req, 'connection') ?? '').toLowerCase().split(',').map(s => s.trim()).includes('upgrade') &&
		header(req, 'sec-websocket-version') === '13' &&
		typeof key === 'string' &&
		/^[A-Za-z0-9+/]{22}==$/.test(key);
	return valid ? 0 : 400;
}

export function acceptUpgrade(req: UpgradeRequest, socket: Duplex): void {
	const accept = createHash('sha1').update(`${header(req, 'sec-websocket-key')}${GUID}`).digest('base64');
	socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
}

export function refuseUpgrade(socket: Duplex, status: number): void {
	const text = status === 403 ? 'Forbidden' : status === 404 ? 'Not Found' : status === 429 ? 'Too Many Requests' : 'Bad Request';
	socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
	setTimeout(() => socket.destroy(), 1000).unref();
}

import type {Logger} from '../../../src/api.js';
import {LIMITS} from './config.js';
import {sanitizeBlock, sanitizeText} from './deps/core.js';
import {formatDeviceContext, sendWithTime, summarizeArgs, type ChatEvent, type ChatSession, type PermissionDecision, type PermissionRequest, type Waiting} from './deps/chat.js';

export type PinMessage = Record<string, unknown> & {t: string};
/** Follows the turn that answers one message. */
export type TurnListener = {
	delta(text: string): void;
	/** A whole block of the answer, after its deltas (if any came). */
	text(text: string): void;
	ask(questions: string[]): void;
	end(): void;
};
export type ChatSource = () => ChatSession | undefined;

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Plain text for a small round screen: no fences, emphasis marks or heading hashes. */
export function screenText(md: string, max: number = LIMITS.textChars): string {
	const lines = sanitizeBlock(md)
		.split('\n')
		.filter(l => !/^\s*```/.test(l))
		.map(l => l.replace(/^#{1,6}\s+/, '').replace(/\*\*|__/g, '').replace(/`([^`]*)`/g, '$1'));
	return clip(lines.join('\n').replace(/\n{3,}/g, '\n\n').trim(), max);
}

function toolSummary(r: Extract<PermissionRequest, {kind: 'tool'}>): {x: string; d: string} {
	const input = r.input;
	const str = (k: string): string => (typeof input[k] === 'string' ? (input[k] as string) : '');
	let x = '';
	if (r.toolName === 'Bash') x = str('command');
	else if (r.toolName === 'WebFetch') x = str('url');
	else if (r.path) x = r.path;
	else x = summarizeArgs(r.toolName, input, 300);
	const preview = r.preview ? r.preview.rows.filter(row => row.kind === 'add' || row.kind === 'del').map(row => `${row.kind === 'add' ? '+' : '-'} ${row.text}`).join('\n') : '';
	const d = [r.description ?? '', ...r.highlights.map(h => h.text), preview].filter(Boolean).join('\n');
	return {x: screenText(x, 600), d: screenText(d, LIMITS.detailChars)};
}

export function askMessage(r: PermissionRequest): PinMessage {
	if (r.kind === 'tool') {
		const {x, d} = toolSummary(r);
		return {t: 'ask', id: r.id, k: 'tool', tool: r.toolName === 'Mcp' ? 'Tool' : r.toolName, x, d};
	}
	return {
		t: 'ask',
		id: r.id,
		k: 'q',
		qs: r.questions.map(q => ({q: sanitizeText(q.question, 300), h: sanitizeText(q.header, 30), m: q.multiSelect, o: q.options.map(o => ({l: sanitizeText(o.label, 100), d: sanitizeText(o.description, 300)}))})),
	};
}

/** Turns a pin's answer into a decision for that request, or undefined when it does not fit it. */
export function decisionFor(r: PermissionRequest, msg: Record<string, unknown>): PermissionDecision | undefined {
	const k = msg['k'];
	if (k === 'deny') return {kind: 'deny'};
	if (r.kind === 'tool') return k === 'allow' ? {kind: 'allow'} : undefined;
	if (k !== 'answers' || typeof msg['a'] !== 'object' || msg['a'] === null) return undefined;
	const a = msg['a'] as Record<string, unknown>;
	const answers: Record<string, string> = {};
	for (const q of r.questions) {
		const v = a[sanitizeText(q.question, 300)] ?? a[q.question];
		if (typeof v !== 'string' || v.trim() === '') return undefined;
		answers[q.question] = v.slice(0, 500);
	}
	return {kind: 'answers', answers};
}

/** A question of any chat, with who asks: the pin may show another chat than the one that waits. */
export function waitingMessage({from, request: r}: Pick<Waiting, 'from' | 'request'>, id: string): PinMessage {
	const m = askMessage({...r, id});
	const who = sanitizeText(from, 40);
	if (!who) return m;
	if (r.kind === 'tool') return {...m, d: [who, m['d']].filter(Boolean).join('\n')};
	return {...m, qs: (m['qs'] as {h: string}[]).map(q => ({...q, h: q.h ? `${who} · ${q.h}` : who}))};
}

type Entry = {r: 'u' | 'a'; x: string};

/** Follows the chat this process holds and speaks the pin's messages for it; every live pin is a client. */
export class ChatBridge {
	readonly #source: ChatSource;
	readonly #log: Logger;
	readonly #clients = new Set<(m: PinMessage) => void>();
	#session: ChatSession | undefined;
	#unsub: (() => void) | undefined;
	#history: Entry[] = [];
	#live = '';
	#liveTimer: NodeJS.Timeout | undefined;
	#queue: {text: string; listener: TurnListener | undefined}[] = [];
	/** Who listens to the turn that runs. */
	#turn: TurnListener | undefined;
	#poll: NodeJS.Timeout | undefined;
	/** What the io module shows here: the questions of every chat. Undefined without it: those of the chat followed. */
	#waiting: readonly Waiting[] | undefined;
	/** The questions the pins hold now, by the short name they know them under. */
	readonly #asks = new Map<string, Waiting>();
	#asked = 0;
	readonly #opener: (() => Promise<void>) | undefined;

	// opener: a new chat in yena (the pin's "New chat", and a message when none is open).
	constructor(source: ChatSource, log: Logger, opener?: () => Promise<void>) {
		this.#source = source;
		this.#log = log;
		this.#opener = opener;
	}

	async #openNew(): Promise<PinMessage[] | undefined> {
		if (!this.#opener) return [{t: 'err', x: 'Start a new chat in Yena'}];
		try {
			await this.#opener();
		} catch (err) {
			this.#log.warn('pin new chat failed', {err});
			return [{t: 'err', x: sanitizeText((err as Error).message ?? 'No new chat', 160)}];
		}
		this.follow();
		return undefined;
	}

	start(): void {
		if (this.#poll) return;
		this.#poll = setInterval(() => this.follow(), 1000);
		this.#poll.unref();
	}

	stop(): void {
		if (this.#poll) clearInterval(this.#poll);
		this.#poll = undefined;
		this.#unsub?.();
		this.#unsub = undefined;
	}

	follow(): void {
		const s = this.#source();
		if (s === this.#session) return;
		this.#unsub?.();
		this.#unsub = undefined;
		this.#session = s;
		this.#endTurn();
		this.#history = [];
		this.#live = '';
		this.#dropQueue();
		if (s) this.#unsub = s.subscribe(e => this.#onEvent(e));
		this.#log.debug('pin bridge follows', {chat: s !== undefined});
		this.#broadcast({t: 'history', items: []});
		this.#broadcast(this.#stateMessage());
	}

	/** All that waits for the user (io's output); undefined: io is gone, the bridge shows its own chat's again. */
	show(waiting: readonly Waiting[] | undefined): void {
		if (!this.#waiting !== !waiting) for (const r of this.#session?.pendingPermissions ?? []) this.#broadcast(waiting ? {t: 'asked', id: r.id} : askMessage(r));
		this.#waiting = waiting;
		const ids = new Set(waiting?.map(w => w.id));
		for (const [short, w] of this.#asks) {
			if (ids.has(w.id)) continue;
			this.#asks.delete(short);
			this.#broadcast({t: 'asked', id: short});
		}
		const held = new Set([...this.#asks.values()].map(w => w.id));
		for (const w of waiting ?? []) {
			if (held.has(w.id)) continue;
			// A pin holds only so many; the next one goes when one is answered.
			if (this.#asks.size >= LIMITS.asks) break;
			const short = `w${++this.#asked}`;
			this.#asks.set(short, w);
			this.#broadcast(waitingMessage(w, short));
		}
	}

	attach(send: (m: PinMessage) => void): () => void {
		this.#clients.add(send);
		return () => this.#clients.delete(send);
	}

	get clients(): number {
		return this.#clients.size;
	}

	#broadcast(m: PinMessage): void {
		for (const c of this.#clients) c(m);
	}

	#stateMessage(): PinMessage {
		const s = this.#session;
		const state = !s || s.state === 'closed' ? 'none' : s.state;
		return {t: 'chat', state, title: s?.title ? sanitizeText(s.title, 80) : ''};
	}

	snapshot(): PinMessage[] {
		this.follow();
		const out: PinMessage[] = [this.#stateMessage(), {t: 'history', items: this.#history.map(e => ({r: e.r, x: e.x}))}];
		if (this.#live) out.push({t: 'delta', x: clip(this.#live, LIMITS.deltaChars)});
		if (this.#waiting) for (const [short, w] of this.#asks) out.push(waitingMessage(w, short));
		else for (const r of this.#session?.pendingPermissions ?? []) out.push(askMessage(r));
		return out;
	}

	#remember(e: Entry): void {
		this.#history.push(e);
		if (this.#history.length > LIMITS.history) this.#history.splice(0, this.#history.length - LIMITS.history);
		this.#broadcast({t: 'msg', r: e.r, x: e.x});
	}

	#flushLive(): void {
		this.#liveTimer = undefined;
		if (!this.#live) return;
		const tail = this.#live.length > LIMITS.deltaChars ? `…${this.#live.slice(-LIMITS.deltaChars)}` : this.#live;
		this.#broadcast({t: 'delta', x: screenText(tail, LIMITS.deltaChars + 1)});
	}

	#onEvent(e: ChatEvent): void {
		if (e.type === 'state' || e.type === 'title') {
			this.#broadcast(this.#stateMessage());
			if (e.type === 'state' && e.state === 'idle') this.#drainQueue();
		} else if (e.type === 'sent') {
			this.#remember({r: 'u', x: screenText(e.text)});
		} else if (e.type === 'permission-requested') {
			if (!this.#waiting) this.#broadcast(askMessage(e.request));
			if (e.request.kind !== 'tool') this.#turn?.ask(e.request.questions.map(q => sanitizeText(q.question, 300)));
		} else if (e.type === 'permission-resolved') {
			if (!this.#waiting) this.#broadcast({t: 'asked', id: e.id});
		} else if (e.type === 'turn-end') {
			this.#endTurn();
			this.#live = '';
			this.#broadcast({t: 'delta', x: ''});
			this.#broadcast({t: 'act', x: ''});
			if (e.outcome !== 'ok' && e.error) this.#broadcast({t: 'err', x: sanitizeText(e.error, 200)});
			this.#broadcast(this.#stateMessage());
		} else if (e.type === 'ui') {
			const u = e.event;
			if (u.kind === 'text-delta') {
				this.#turn?.delta(u.text);
				this.#live += u.text;
				if (this.#live.length > 4 * LIMITS.textChars) this.#live = this.#live.slice(-2 * LIMITS.textChars);
				this.#liveTimer ??= setTimeout(() => this.#flushLive(), LIMITS.deltaMs);
			} else if (u.kind === 'text') {
				this.#turn?.text(u.text);
				this.#live = '';
				if (this.#liveTimer) clearTimeout(this.#liveTimer);
				this.#liveTimer = undefined;
				const x = screenText(u.text);
				if (x) this.#remember({r: 'a', x});
			} else if (u.kind === 'tool-use') {
				this.#broadcast({t: 'act', x: sanitizeText(`${u.name} ${summarizeArgs(u.name, u.input, 100)}`, 120)});
			}
		}
	}

	#endTurn(): void {
		const turn = this.#turn;
		this.#turn = undefined;
		turn?.end();
	}

	#dropQueue(): void {
		for (const q of this.#queue.splice(0)) q.listener?.end();
	}

	#start(s: ChatSession, text: string, listener: TurnListener | undefined): void {
		this.#endTurn();
		this.#turn = listener;
		try {
			// Only a spoken message has a listener: it reads the answer aloud.
			sendWithTime(s, text, {context: formatDeviceContext({device: 'pin', spoken: listener !== undefined})});
		} catch (err) {
			this.#endTurn();
			throw err;
		}
	}

	#drainQueue(): void {
		const s = this.#session;
		const next = this.#queue.shift();
		if (!s || next === undefined) return;
		try {
			this.#start(s, next.text, next.listener);
		} catch (err) {
			this.#log.warn('pin message not sent', {err});
			this.#broadcast({t: 'err', x: 'Yena did not take the message'});
		}
	}

	/** One message from a pin; returns a reply for that pin only. `listener` follows the answer to a `send`. */
	async handle(msg: Record<string, unknown>, listener?: TurnListener): Promise<PinMessage[]> {
		this.follow();
		const s = this.#session;
		switch (msg['t']) {
			case 'sync':
				return this.snapshot();
			case 'send': {
				const text = typeof msg['x'] === 'string' ? msg['x'].trim() : '';
				if (!text) return [];
				if (text.length > LIMITS.sendChars) return [{t: 'err', x: 'The message is too long'}];
				if (!s || s.state === 'closed') {
					const failed = await this.#openNew();
					if (failed) return failed;
					const opened = this.#source();
					if (!opened || opened.state !== 'idle') return [{t: 'err', x: 'No chat is open in Yena'}];
					return this.handle(msg, listener);
				}
				if (s.state === 'running') {
					if (this.#queue.length >= 3) return [{t: 'err', x: 'Yena is busy; wait for the answer'}];
					this.#queue.push({text, listener});
					return [{t: 'err', x: 'Queued until Yena finishes'}];
				}
				try {
					this.#start(s, text, listener);
				} catch (err) {
					this.#log.warn('pin message not sent', {err});
					return [{t: 'err', x: sanitizeText((err as Error).message ?? 'Not sent', 160)}];
				}
				return [];
			}
			case 'answer': {
				const id = typeof msg['id'] === 'string' ? msg['id'] : '';
				const waiting = this.#asks.get(id);
				if (waiting) {
					const d = decisionFor(waiting.request, msg);
					// The pin has let go of the question, so it gets it again.
					if (!d) return [{t: 'err', x: 'That answer does not fit the question'}, waitingMessage(waiting, id)];
					const ok = waiting.answer(d);
					this.#log.info('pin answered', {kind: waiting.request.kind, decision: d.kind, ok});
					return ok ? [] : [{t: 'asked', id}];
				}
				const r = this.#waiting ? undefined : s?.pendingPermissions.find(p => p.id === id);
				if (!s || !r) return [{t: 'asked', id}];
				const d = decisionFor(r, msg);
				if (!d) return [{t: 'err', x: 'That answer does not fit the question'}];
				const ok = s.answerPermission(id, d);
				this.#log.info('pin answered', {kind: r.kind, decision: d.kind, ok});
				return ok ? [] : [{t: 'asked', id}];
			}
			case 'stop':
				this.#dropQueue();
				if (s && s.state === 'running') await s.interrupt();
				return [];
			case 'new':
				this.#dropQueue();
				return (await this.#openNew()) ?? [];
			default:
				return [];
		}
	}
}

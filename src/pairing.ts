import {LIMITS} from './config.js';
import {hmac, pairKeys, sameBytes, shared, type Ephemeral, type PairKeys} from './protocol.js';

export type Pending = {
	remote: string;
	id: string;
	ed: Buffer;
	eph: Ephemeral;
	proof?: Buffer;
	/** The paired pin this one already is: it proved the key it still holds. */
	was?: string;
	at: number;
	finish(dev: string, keys: PairKeys, name: string): Promise<void>;
	fail(code: string): void;
};

/** Pins waiting with a code on their screen; `pin pair <code>` finds the one that proved knowledge of it. */
export class Pairings {
	readonly #pending = new Set<Pending>();
	readonly #now: () => number;

	constructor(now: () => number = Date.now) {
		this.#now = now;
	}

	sweep(): void {
		for (const p of this.#pending) {
			if (this.#now() - p.at > LIMITS.pairingTtlMs) {
				this.#pending.delete(p);
				p.fail('expired');
			}
		}
	}

	add(p: Pending): boolean {
		this.sweep();
		// One waiting pin per address: a single client cannot hold every slot and keep the user from pairing. The newest
		// one counts: a pin that lost its connection comes back while yena still takes the old one for alive.
		for (const other of this.#pending) {
			if (other.remote !== p.remote) continue;
			this.#pending.delete(other);
			other.fail('replaced');
		}
		if (this.#pending.size >= LIMITS.pendingPairings) return false;
		this.#pending.add(p);
		return true;
	}

	remove(p: Pending): void {
		this.#pending.delete(p);
	}

	get size(): number {
		this.sweep();
		return this.#pending.size;
	}

	match(code: string): {pending: Pending; keys: PairKeys} | undefined {
		this.sweep();
		for (const p of this.#pending) {
			if (!p.proof) continue;
			let keys: PairKeys;
			try {
				keys = pairKeys(shared(p.eph, p.ed), code, p.ed, p.eph.pub);
			} catch {
				continue;
			}
			if (sameBytes(hmac(keys.kd, 'device'), p.proof)) {
				this.#pending.delete(p);
				return {pending: p, keys};
			}
		}
		return undefined;
	}
}

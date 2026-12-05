import {LIMITS} from './config.js';

/** Upgrades per IP per minute and a cap on sockets that have not authenticated yet. */
export class RateGate {
	readonly #ips = new Map<string, number[]>();
	#open = 0;
	readonly #now: () => number;

	constructor(now: () => number = Date.now) {
		this.#now = now;
	}

	admit(ip: string): boolean {
		const now = this.#now();
		const recent = (this.#ips.get(ip) ?? []).filter(t => now - t < 60_000);
		if (recent.length >= LIMITS.upgradesPerMinute || this.#open >= LIMITS.unauthenticated) {
			this.#ips.set(ip, recent);
			return false;
		}
		recent.push(now);
		if (!this.#ips.has(ip) && this.#ips.size >= 256) {
			const oldest = this.#ips.keys().next().value;
			if (oldest !== undefined) this.#ips.delete(oldest);
		}
		this.#ips.set(ip, recent);
		this.#open++;
		return true;
	}

	release(): void {
		if (this.#open > 0) this.#open--;
	}

	get open(): number {
		return this.#open;
	}
}

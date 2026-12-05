/** PIN1, the secure channel between a pin and yena (PROTOCOL.md). Pure node:crypto. */
import {createCipheriv, createDecipheriv, createHmac, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, timingSafeEqual, type KeyObject} from 'node:crypto';

export const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const CODE_LENGTH = 12;
export const NONCE_BYTES = 16;
export const TAG_BYTES = 16;
export const MAX_FRAME = 65_536;

export type Ephemeral = {priv: KeyObject; pub: Buffer};

export function ephemeral(): Ephemeral {
	const {privateKey, publicKey} = generateKeyPairSync('x25519');
	return {priv: privateKey, pub: Buffer.from(publicKey.export({format: 'jwk'}).x as string, 'base64url')};
}

/** X25519 with a peer's raw key; a low-order point (all-zero result) is refused, as libsodium does. */
export function shared(own: Ephemeral, peer: Buffer): Buffer {
	if (peer.length !== 32) throw new Error('Bad public key');
	const key = createPublicKey({key: {kty: 'OKP', crv: 'X25519', x: peer.toString('base64url')}, format: 'jwk'});
	const s = diffieHellman({privateKey: own.priv, publicKey: key});
	if (s.every(b => b === 0)) throw new Error('Bad public key');
	return s;
}

const hkdf = (ikm: Buffer, salt: Buffer, info: Buffer, len: number): Buffer => Buffer.from(hkdfSync('sha256', ikm, salt, info, len));

export const hmac = (key: Buffer, msg: string): Buffer => createHmac('sha256', key).update(msg, 'utf8').digest();

export const sameBytes = (a: Buffer, b: Buffer): boolean => a.length === b.length && timingSafeEqual(a, b);

/** The code a user types: case, spaces and dashes do not matter; O reads as 0, I and L as 1. */
export function normalizeCode(input: string): string | undefined {
	const c = input.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
	if (c.length !== CODE_LENGTH) return undefined;
	for (const ch of c) if (!CODE_ALPHABET.includes(ch)) return undefined;
	return c;
}

export type PairKeys = {kd: Buffer; ky: Buffer; dk: Buffer};

/** Pairing keys; ed is the device's ephemeral key, ey yena's. */
export function pairKeys(ss: Buffer, code: string, ed: Buffer, ey: Buffer): PairKeys {
	const okm = hkdf(ss, Buffer.from(code, 'ascii'), Buffer.concat([Buffer.from('yenapin-pair-v1', 'ascii'), ed, ey]), 96);
	return {kd: okm.subarray(0, 32), ky: okm.subarray(32, 64), dk: okm.subarray(64, 96)};
}

export type Channel = {tx: Buffer; rx: Buffer; ntx: bigint; nrx: bigint};

/** Session keys seen from yena: the device sends with the first half, so yena receives with it. */
export function sessionChannel(ss: Buffer, dk: Buffer, dev: string, ed: Buffer, ey: Buffer, nd: Buffer, ny: Buffer): Channel {
	const devBytes = Buffer.from(dev, 'utf8');
	if (devBytes.length > 64) throw new Error('Bad device id');
	const info = Buffer.concat([Buffer.from('yenapin-session-v1', 'ascii'), Buffer.from([devBytes.length]), devBytes, ed, ey, nd, ny]);
	const okm = hkdf(ss, dk, info, 64);
	return {rx: okm.subarray(0, 32), tx: okm.subarray(32, 64), ntx: 0n, nrx: 0n};
}

const nonceOf = (n: bigint): Buffer => {
	const b = Buffer.alloc(12);
	b.writeBigUInt64LE(n, 4);
	return b;
};

export function seal(ch: Channel, plain: Buffer): Buffer {
	const c = createCipheriv('chacha20-poly1305', ch.tx, nonceOf(ch.ntx++), {authTagLength: TAG_BYTES});
	return Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
}

/** Opens the next frame; undefined when it does not authenticate (the counter does not move then). */
export function open(ch: Channel, sealed: Buffer): Buffer | undefined {
	if (sealed.length < TAG_BYTES) return undefined;
	try {
		const d = createDecipheriv('chacha20-poly1305', ch.rx, nonceOf(ch.nrx), {authTagLength: TAG_BYTES});
		d.setAuthTag(sealed.subarray(sealed.length - TAG_BYTES));
		const out = Buffer.concat([d.update(sealed.subarray(0, sealed.length - TAG_BYTES)), d.final()]);
		ch.nrx++;
		return out;
	} catch {
		return undefined;
	}
}

export const newDeviceId = (): string => `p${randomBytes(6).toString('hex')}`;
export const newNonce = (): Buffer => randomBytes(NONCE_BYTES);

export function b64(value: unknown, len: number): Buffer | undefined {
	if (typeof value !== 'string' || value.length > 200 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return undefined;
	const b = Buffer.from(value, 'base64');
	return b.length === len ? b : undefined;
}

export const PIN_PATH = '/pin';
export const PIN_KIND = 'pin';
export const ACCOUNT_PREFIX = 'pin-';
export const NAME_RE = /^[a-z][a-z0-9-]{0,23}$/;

export const LIMITS = {
	pingMs: 20_000,
	silenceMs: 70_000,
	sendQueueBytes: 1 << 20,
	message: 65_536,
	handshakeMs: 20_000,
	pairingTtlMs: 10 * 60_000,
	pendingPairings: 4,
	unauthenticated: 16,
	unauthenticatedPerIp: 16,
	upgradesPerIpPerMinute: 30,
	failedHandshakesPerIp: 5,
	failedWindowMs: 10 * 60_000,
	blockMs: 15 * 60_000,
	trustedMs: 30 * 24 * 3600_000,
	trustedIps: 64,
	trackedIps: 10_000,
	pins: 8,
	/** Questions a pin keeps at once (yenapin's ASK_MAX). */
	asks: 8,
	history: 30,
	textChars: 6000,
	sendChars: 4000,
	deltaMs: 300,
	deltaChars: 700,
	detailChars: 1500,
	firmwareBytes: 8 * 1024 * 1024,
	firmwareTokenMs: 10 * 60_000,
	firmwareCheckMs: 10 * 60_000,
	logLines: 200,
	logPartChars: 4096,
	logFileBytes: 8 * 1024 * 1024,
	logForce: 3,
	logForceMax: 100,
	logShow: 50,
	logShowMax: 2000,
	recSeconds: 60,
	speakChars: 1500,
	voiceCheckMs: 30_000,
} as const;

/** Audio on the wire (PROTOCOL.md, Voice): a sealed frame of AUDIO.mark, the speech's id and 16 kHz mono PCM. */
export const AUDIO = {
	mark: 0x01,
	bytesPerSecond: 32_000,
	/** 100 ms */
	chunkBytes: 3200,
	/** How far ahead of the pin's speaker speech is sent (the pin keeps 12 s). */
	aheadMs: 4000,
} as const;

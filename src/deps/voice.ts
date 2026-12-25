import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const MANIFEST = new URL('../../../voice/yena.json', import.meta.url);
/** Found from the manifest: yenapi's boundary test takes a literal path to a module that is not installed for a mistake. */
const ENTRY = new URL('src/public.ts', MANIFEST);

type Side = {ready: boolean; problem?: string};

/** What the pin uses of the voice module (its `voiceService()`). */
export type VoiceService = {
	status(): Promise<{hear: Side; speak: Side}>;
	transcribe(pcm: Buffer, opts: {signal?: AbortSignal}): Promise<string>;
	speak(text: string, opts: {signal?: AbortSignal}): AsyncIterable<Buffer>;
	warm(): Promise<void>;
};

export type Voice = {
	service: VoiceService;
	/** Splits an answer that is still being written into sentences to read aloud. */
	spoken(): {push(text: string): string[]; end(): string[]};
	/** The words of an error meant for the user; undefined for any other. */
	reason(err: unknown): string | undefined;
};

type Entry = {voiceService?(): VoiceService | undefined; SpokenText?: new () => ReturnType<Voice['spoken']>; VoiceError?: new (...a: never[]) => Error; VOICE_RATE?: unknown};

/**
 * The voice module, asked for at each use (it may be installed, updated or reloaded meanwhile): undefined when it is
 * not installed (the pin then has its keyboard), a text when it is but cannot be used.
 */
export async function loadVoice(): Promise<Voice | string | undefined> {
	if (!existsSync(fileURLToPath(MANIFEST))) return undefined;
	let mod: Entry;
	try {
		mod = (await import(ENTRY.href)) as Entry;
	} catch {
		return 'The voice module does not load';
	}
	const {SpokenText, VoiceError} = mod;
	const service = mod.voiceService?.();
	if (!service) return 'The voice module is not running';
	if (!SpokenText || !VoiceError || mod.VOICE_RATE !== 16_000) return 'The voice module is too new or too old for the pin';
	return {service, spoken: () => new SpokenText(), reason: err => (err instanceof VoiceError ? err.message : undefined)};
}

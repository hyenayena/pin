/**
 * The pin draws one image per emoji code point (Noto, yenapin's emoji.bin): sequences become what it can draw.
 * Keycaps become their character, flags their two letters, skin tones and variation selectors go, and a ZWJ
 * sequence (a family, a profession) keeps its first emoji.
 */
const KEYCAP = /([0-9#*])️?⃣/gu;
const REGIONAL = /[\u{1F1E6}-\u{1F1FF}]/gu;
const TAGS = /[\u{E0020}-\u{E007F}]/gu;
const TONES = /[\u{1F3FB}-\u{1F3FF}]/gu;
const ZWJ_TAIL = /‍(?:\p{Extended_Pictographic}|\p{Emoji_Component})[︎️]?/gu;
const LEFTOVER = /[︎️‍]/gu;

export function pinGlyphs(text: string): string {
	return text
		.replace(KEYCAP, '$1')
		.replace(REGIONAL, ch => String.fromCharCode(0x41 + (ch.codePointAt(0) as number) - 0x1f1e6))
		.replace(TAGS, '')
		.replace(TONES, '')
		.replace(ZWJ_TAIL, '')
		.replace(LEFTOVER, '');
}

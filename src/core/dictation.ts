/** Nova-3 monolingual language codes, including documented locale aliases.
 * Source: https://developers.deepgram.com/docs/models-languages-overview
 * Multilingual is a separate mode; its supported language set differs.
 */
const NOVA_3_LANGUAGES = [
	["Afrikaans", ["af", "af-ZA"]],
	["Arabic", ["ar", "ar-AE", "ar-SA", "ar-QA", "ar-KW", "ar-SY", "ar-LB", "ar-PS", "ar-JO", "ar-EG", "ar-SD", "ar-TD", "ar-MA", "ar-DZ", "ar-TN", "ar-IQ", "ar-IR"]],
	["Armenian", ["hy"]],
	["Assamese", ["as", "as-IN"]],
	["Belarusian", ["be"]],
	["Bengali", ["bn"]],
	["Bosnian", ["bs"]],
	["Bulgarian", ["bg"]],
	["Catalan", ["ca"]],
	["Chinese (Cantonese, Traditional)", ["zh-HK"]],
	["Chinese (Mandarin, Simplified)", ["zh", "zh-CN", "zh-Hans"]],
	["Chinese (Mandarin, Traditional)", ["zh-TW", "zh-Hant"]],
	["Croatian", ["hr"]],
	["Czech", ["cs", "cs-CZ"]],
	["Danish", ["da", "da-DK"]],
	["Dutch", ["nl"]],
	["English", ["en", "en-US", "en-AU", "en-GB", "en-IN", "en-NZ"]],
	["Estonian", ["et"]],
	["Finnish", ["fi"]],
	["Flemish", ["nl-BE"]],
	["French", ["fr", "fr-CA"]],
	["Georgian", ["ka", "ka-GE"]],
	["German", ["de"]],
	["German (Switzerland)", ["de-CH"]],
	["Greek", ["el"]],
	["Gujarati", ["gu", "gu-IN"]],
	["Hebrew", ["he"]],
	["Hindi", ["hi"]],
	["Hungarian", ["hu"]],
	["Indonesian", ["id"]],
	["Italian", ["it"]],
	["Japanese", ["ja"]],
	["Kannada", ["kn"]],
	["Kazakh", ["kk", "kk-KZ"]],
	["Korean", ["ko", "ko-KR"]],
	["Latvian", ["lv"]],
	["Lithuanian", ["lt"]],
	["Macedonian", ["mk"]],
	["Malay", ["ms"]],
	["Marathi", ["mr"]],
	["Mongolian", ["mn"]],
	["Nepali", ["ne"]],
	["Norwegian", ["no"]],
	["Pashto", ["ps", "ps-AF"]],
	["Persian", ["fa"]],
	["Polish", ["pl"]],
	["Portuguese", ["pt", "pt-BR", "pt-PT"]],
	["Punjabi", ["pa", "pa-IN"]],
	["Romanian", ["ro"]],
	["Russian", ["ru"]],
	["Serbian", ["sr"]],
	["Slovak", ["sk"]],
	["Slovenian", ["sl"]],
	["Spanish", ["es", "es-419"]],
	["Swedish", ["sv", "sv-SE"]],
	["Tagalog", ["tl"]],
	["Tamil", ["ta"]],
	["Telugu", ["te"]],
	["Thai", ["th", "th-TH"]],
	["Turkish", ["tr", "tr-TR"]],
	["Ukrainian", ["uk"]],
	["Urdu", ["ur"]],
	["Vietnamese", ["vi"]],
] as const;

export type DictationLanguage = "multi" | (typeof NOVA_3_LANGUAGES)[number][1][number];

export const DICTATION_LANGUAGES: readonly { code: DictationLanguage; label: string }[] = [
	{ code: "multi", label: "Multilingual" },
	...NOVA_3_LANGUAGES.flatMap(([name, codes]) =>
		codes.map((code, i) => ({ code, label: i === 0 ? name : `${name} (${code})` })),
	).sort((a, b) => a.label.localeCompare(b.label, "en")),
];

export function isDictationLanguage(value: unknown): value is DictationLanguage {
	return DICTATION_LANGUAGES.some(({ code }) => code === value);
}

/** Only language varies. Keep the owner's tuned streaming parameters. */
export function deepgramListenUrl(language: DictationLanguage): string {
	return "wss://api.deepgram.com/v1/listen" +
		"?model=nova-3&encoding=linear16&sample_rate=16000&channels=1" +
		"&smart_format=true&punctuate=true&endpointing=300" +
		`&language=${encodeURIComponent(language)}`;
}

/** The speech services dictation can use. Local Server is any
 * OpenAI-compatible transcription server; the app knows only its address. */
export const DICTATION_SERVICES = [
	{ id: "deepgram", label: "Deepgram" },
	{ id: "local", label: "Local Server" },
] as const;

export type DictationService = (typeof DICTATION_SERVICES)[number]["id"];

export function isDictationService(value: unknown): value is DictationService {
	return DICTATION_SERVICES.some(({ id }) => id === value);
}

/** The model name sent to a local server when neither Settings nor LH_STT_MODEL names one. */
export const DEFAULT_STT_MODEL = "whisper-1";

/** A local server takes the base language: `en-AU` is sent as `en`. Multilingual sends none, so the server detects it. */
export function dictationBaseLanguage(language: DictationLanguage): string | undefined {
	return language === "multi" ? undefined : language.split("-")[0];
}

/** The capture format: linear16, 16 kHz, mono. */
export const DICTATION_SAMPLE_RATE = 16_000;

/** A local recording stops by itself after 10 minutes, about 19.2 MB of audio. */
export const LOCAL_DICTATION_MAX_SAMPLES = 10 * 60 * DICTATION_SAMPLE_RATE;

/** The largest WAV the transcribe route accepts: the header and 10 minutes of samples. */
export const LOCAL_DICTATION_MAX_WAV_BYTES = 44 + LOCAL_DICTATION_MAX_SAMPLES * 2;

export const DICTATION_TIME_LIMIT = "Dictation stopped at 10 minutes";
export const DICTATION_NO_ADDRESS = "Dictation needs a server address";
export const DICTATION_UNREACHABLE = "Dictation server is not reachable";
export function dictationServerError(status: number): string {
	return `Dictation server returned an error (${status})`;
}

/** True when the bytes are the WAV pcmToWav writes: the 44-byte header with a
 *  RIFF size that matches the body, 16-bit PCM, one channel at 16,000 Hz, and
 *  an even number of data bytes after it. */
export function isDictationWav(wav: Uint8Array): boolean {
	if (wav.byteLength < 44) return false;
	const ascii = (offset: number) => String.fromCharCode(...wav.subarray(offset, offset + 4));
	const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
	const dataBytes = wav.byteLength - 44;
	return ascii(0) === "RIFF" && view.getUint32(4, true) === wav.byteLength - 8 && ascii(8) === "WAVE" &&
		ascii(12) === "fmt " && view.getUint32(16, true) === 16 &&
		view.getUint16(20, true) === 1 && view.getUint16(22, true) === 1 &&
		view.getUint32(24, true) === DICTATION_SAMPLE_RATE && view.getUint32(28, true) === DICTATION_SAMPLE_RATE * 2 &&
		view.getUint16(32, true) === 2 && view.getUint16(34, true) === 16 &&
		ascii(36) === "data" && view.getUint32(40, true) === dataBytes && dataBytes % 2 === 0;
}

/** Wraps captured 16-bit little-endian PCM frames as one mono WAV file.
 *  A frame with an odd number of bytes is not 16-bit PCM and is refused. */
export function pcmToWav(frames: readonly ArrayBufferView[], sampleRate = DICTATION_SAMPLE_RATE): Uint8Array<ArrayBuffer> {
	if (frames.some((frame) => frame.byteLength % 2 !== 0)) throw new RangeError("16-bit PCM must have an even number of bytes");
	const dataBytes = frames.reduce((total, frame) => total + frame.byteLength, 0);
	const wav = new Uint8Array(44 + dataBytes);
	const view = new DataView(wav.buffer);
	const ascii = (offset: number, text: string) => {
		for (let i = 0; i < text.length; i++) wav[offset + i] = text.charCodeAt(i);
	};
	ascii(0, "RIFF");
	view.setUint32(4, 36 + dataBytes, true);
	ascii(8, "WAVE");
	ascii(12, "fmt ");
	view.setUint32(16, 16, true); // fmt chunk size
	view.setUint16(20, 1, true); // PCM
	view.setUint16(22, 1, true); // mono
	view.setUint32(24, sampleRate, true);
	view.setUint32(28, sampleRate * 2, true); // byte rate
	view.setUint16(32, 2, true); // block align
	view.setUint16(34, 16, true); // bits per sample
	ascii(36, "data");
	view.setUint32(40, dataBytes, true);
	let offset = 44;
	for (const frame of frames) {
		wav.set(new Uint8Array(frame.buffer, frame.byteOffset, frame.byteLength), offset);
		offset += frame.byteLength;
	}
	return wav;
}

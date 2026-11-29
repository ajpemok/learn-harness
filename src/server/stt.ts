/**
 * Local Server dictation: forwards one WAV recording to an OpenAI-compatible
 * transcription server. The browser cannot call the server itself, because a
 * page on a public HTTPS origin cannot reach a plain LAN address. The audio
 * stays in memory and is never logged.
 */
import {
	DICTATION_NO_ADDRESS,
	DICTATION_UNREACHABLE,
	dictationBaseLanguage,
	dictationServerError,
	type DictationLanguage,
} from "../core/dictation.ts";
import { normalizeBaseUrl } from "../core/settings.ts";

/** The speech server's deadline, covering the reply body as well. */
export const STT_DEADLINE_MS = 60_000;

export type TranscribeResult =
	| { ok: true; text: string }
	| { ok: false; status: number; message: string };

export async function transcribeAudio({ audio, language, url, model, apiKey, timeoutMs = STT_DEADLINE_MS }: {
	audio: ArrayBuffer;
	language: DictationLanguage;
	url: string;
	model: string;
	apiKey?: string;
	timeoutMs?: number;
}): Promise<TranscribeResult> {
	const base = normalizeBaseUrl(url);
	if (!base) return { ok: false, status: 503, message: DICTATION_NO_ADDRESS };
	const form = new FormData();
	form.append("file", new Blob([audio], { type: "audio/wav" }), "dictation.wav");
	form.append("model", model);
	form.append("response_format", "json");
	const baseLanguage = dictationBaseLanguage(language);
	if (baseLanguage) form.append("language", baseLanguage);
	const signal = AbortSignal.timeout(timeoutMs);
	let res: Response;
	try {
		res = await fetch(`${base}/audio/transcriptions`, {
			method: "POST",
			body: form,
			headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
			signal,
		});
	} catch {
		return { ok: false, status: 502, message: DICTATION_UNREACHABLE };
	}
	if (!res.ok) {
		await res.body?.cancel().catch(() => {});
		return { ok: false, status: 502, message: dictationServerError(res.status) };
	}
	let text: unknown;
	try {
		text = ((await res.json()) as { text?: unknown } | null)?.text;
	} catch {
		if (signal.aborted) return { ok: false, status: 502, message: DICTATION_UNREACHABLE };
	}
	if (typeof text !== "string") return { ok: false, status: 502, message: dictationServerError(res.status) };
	return { ok: true, text: text.trim() };
}

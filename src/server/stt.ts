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
	type DictationService,
} from "../core/dictation.ts";
import { normalizeBaseUrl, type DictationSettings } from "../core/settings.ts";
import { dictationEnvDefaults, resolveDictation } from "../core/settings-resolution.ts";

/** The speech server's deadline, covering the reply body as well. */
export const STT_DEADLINE_MS = 90_000;
/** The reachability check's deadline. */
export const STT_REACH_DEADLINE_MS = 3_000;
/** The most of a speech server's reply the app server reads. */
export const STT_REPLY_MAX_BYTES = 1024 * 1024;

export interface SttTarget {
	service: DictationService;
	url: string;
	model: string;
	/** LH_STT_API_KEY, present only when the address is the one LH_STT_URL sets. */
	apiKey?: string;
}

/** The service, address, model and key one request uses. A Server Address
 *  from Settings never receives the environment's key. */
export function sttTarget(section: DictationSettings | undefined, env: Record<string, string | undefined>): SttTarget {
	const defaults = dictationEnvDefaults(env);
	const { service, url, model } = resolveDictation(section, defaults);
	const key = env.LH_STT_API_KEY?.trim();
	return { service, url, model, ...(key && url && url === defaults.url ? { apiKey: key } : {}) };
}

function authorization(apiKey: string | undefined): HeadersInit | undefined {
	return apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined;
}

/** Any HTTP reply to `GET <address>/models`, whatever its status, counts as reachable. */
export async function sttReachable({ url, apiKey, timeoutMs = STT_REACH_DEADLINE_MS, signal }: {
	url: string;
	apiKey?: string;
	timeoutMs?: number;
	signal?: AbortSignal;
}): Promise<boolean> {
	const base = normalizeBaseUrl(url);
	if (!base) return false;
	try {
		const res = await fetch(`${base}/models`, {
			headers: authorization(apiKey),
			redirect: "manual",
			signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
		});
		await res.body?.cancel().catch(() => {});
		return true;
	} catch {
		return false;
	}
}

export type TranscribeResult =
	| { ok: true; text: string }
	| { ok: false; status: number; message: string };

/** Reads at most `limit` bytes of a reply, or returns null when it is longer. */
async function readReply(res: Response, limit: number): Promise<Uint8Array | null> {
	if (Number(res.headers.get("content-length")) > limit) {
		await res.body?.cancel().catch(() => {});
		return null;
	}
	const reader = res.body?.getReader();
	if (!reader) return new Uint8Array();
	const chunks: Uint8Array[] = [];
	let bytes = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			bytes += value.byteLength;
			if (bytes > limit) return null;
			chunks.push(value);
		}
	} finally {
		await reader.cancel().catch(() => {});
	}
	const body = new Uint8Array(bytes);
	let offset = 0;
	for (const chunk of chunks) {
		body.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return body;
}

export async function transcribeAudio({ audio, language, url, model, apiKey, timeoutMs = STT_DEADLINE_MS, signal }: {
	audio: Uint8Array<ArrayBuffer> | ArrayBuffer;
	language: DictationLanguage;
	url: string;
	model: string;
	apiKey?: string;
	timeoutMs?: number;
	/** The incoming request's signal: a cancel in the browser aborts the upstream request. */
	signal?: AbortSignal;
}): Promise<TranscribeResult> {
	const base = normalizeBaseUrl(url);
	if (!base) return { ok: false, status: 503, message: DICTATION_NO_ADDRESS };
	const form = new FormData();
	form.append("file", new Blob([audio], { type: "audio/wav" }), "dictation.wav");
	form.append("model", model);
	form.append("response_format", "json");
	const baseLanguage = dictationBaseLanguage(language);
	if (baseLanguage) form.append("language", baseLanguage);
	const deadline = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]);
	let res: Response;
	try {
		res = await fetch(`${base}/audio/transcriptions`, {
			method: "POST",
			body: form,
			headers: authorization(apiKey),
			redirect: "manual",
			signal: deadline,
		});
	} catch {
		return { ok: false, status: 502, message: DICTATION_UNREACHABLE };
	}
	if (!res.ok) {
		await res.body?.cancel().catch(() => {});
		return { ok: false, status: 502, message: dictationServerError(res.status) };
	}
	let reply: Uint8Array | null;
	try {
		reply = await readReply(res, STT_REPLY_MAX_BYTES);
	} catch {
		return { ok: false, status: 502, message: DICTATION_UNREACHABLE };
	}
	if (!reply) return { ok: false, status: 502, message: dictationServerError(res.status) };
	let text: unknown;
	try {
		text = (JSON.parse(new TextDecoder().decode(reply)) as { text?: unknown } | null)?.text;
	} catch {}
	if (typeof text !== "string") return { ok: false, status: 502, message: dictationServerError(res.status) };
	return { ok: true, text: text.trim() };
}

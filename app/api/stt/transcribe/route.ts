/**
 * Local Server dictation. The address and model come from Settings, falling
 * back to LH_STT_URL and LH_STT_MODEL. LH_STT_API_KEY stays on the server and
 * is sent only to the LH_STT_URL address.
 *
 * GET /api/stt/transcribe: whether the speech server answers. 204 when
 * `GET <address>/models` gets any HTTP reply within 3 seconds, 502 {message}
 * when it does not, 503 {message} without an address.
 *
 * POST /api/stt/transcribe?language=<code>: one WAV recording (16 kHz, mono,
 * 16-bit PCM, the 44-byte header the browser writes) with
 * `Content-Type: audio/wav`, at most 10 minutes long. 200 {text}, or {message}
 * with a failure status: 415 for another content type, 413 for a body over the
 * cap or unlike its Content-Length, 400 for a body that is not such a WAV. The
 * app's proxy buffers the body, up to its 26 MiB `proxyClientMaxBodySize`,
 * before this handler runs, so the 413 comes after the upload. The audio is
 * held in memory only and never logged.
 */
import {
	DICTATION_NO_ADDRESS,
	DICTATION_UNREACHABLE,
	isDictationLanguage,
	isDictationWav,
	LOCAL_DICTATION_MAX_WAV_BYTES,
} from "@/src/core";
import { settingsStore, sttReachable, sttTarget, transcribeAudio } from "@/src/server";

export const dynamic = "force-dynamic";

const TOO_LARGE = { message: "Dictation recording is too large" };

/** The whole body, or null when it is over the cap or unlike its declared length. */
async function readRecording(request: Request): Promise<Uint8Array<ArrayBuffer> | null> {
	const declaredHeader = request.headers.get("content-length");
	const declared = declaredHeader === null ? null : Number(declaredHeader);
	if (declared !== null && !(declared <= LOCAL_DICTATION_MAX_WAV_BYTES)) {
		void request.body?.cancel().catch(() => {});
		return null;
	}
	const reader = request.body?.getReader();
	const chunks: Uint8Array[] = [];
	let bytes = 0;
	if (reader) {
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				bytes += value.byteLength;
				if (bytes > LOCAL_DICTATION_MAX_WAV_BYTES) return null;
				chunks.push(value);
			}
		} finally {
			void reader.cancel().catch(() => {});
		}
	}
	if (declared !== null && declared !== bytes) return null;
	const body = new Uint8Array(bytes);
	let offset = 0;
	for (const chunk of chunks) {
		body.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return body;
}

export async function GET(request: Request) {
	const { url, apiKey } = sttTarget(settingsStore.readSettings()?.dictation, process.env);
	if (!url) return Response.json({ message: DICTATION_NO_ADDRESS }, { status: 503 });
	return await sttReachable({ url, apiKey, signal: request.signal })
		? new Response(null, { status: 204 })
		: Response.json({ message: DICTATION_UNREACHABLE }, { status: 502 });
}

export async function POST(request: Request) {
	const language = new URL(request.url).searchParams.get("language");
	if (!isDictationLanguage(language)) {
		return Response.json({ message: "Unsupported dictation language" }, { status: 400 });
	}
	const type = request.headers.get("content-type")?.split(";")[0]!.trim().toLowerCase();
	if (type !== "audio/wav") {
		void request.body?.cancel().catch(() => {});
		return Response.json({ message: "Dictation recording must be audio/wav" }, { status: 415 });
	}
	const { url, model, apiKey } = sttTarget(settingsStore.readSettings()?.dictation, process.env);
	if (!url) {
		void request.body?.cancel().catch(() => {});
		return Response.json({ message: DICTATION_NO_ADDRESS }, { status: 503 });
	}
	let audio: Uint8Array<ArrayBuffer> | null;
	try {
		audio = await readRecording(request);
	} catch {
		return Response.json(TOO_LARGE, { status: 413 });
	}
	if (!audio) return Response.json(TOO_LARGE, { status: 413 });
	if (!isDictationWav(audio)) return Response.json({ message: "Dictation recording is not a 16 kHz mono 16-bit WAV" }, { status: 400 });
	const result = await transcribeAudio({ audio, language, url, model, apiKey, signal: request.signal });
	return result.ok
		? Response.json({ text: result.text })
		: Response.json({ message: result.message }, { status: result.status });
}

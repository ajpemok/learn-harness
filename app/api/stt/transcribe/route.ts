/**
 * POST /api/stt/transcribe?language=<code> — Local Server dictation.
 *
 * Body: one WAV recording (16 kHz, mono, 16-bit). The address and model come
 * from Settings, falling back to LH_STT_URL and LH_STT_MODEL; the optional
 * LH_STT_API_KEY stays on the server. 200 {text}, or {message} with a
 * failure status. The audio is held in memory only and never logged.
 */
import { dictationEnvDefaults, isDictationLanguage, resolveDictation, DICTATION_NO_ADDRESS } from "@/src/core";
import { settingsStore, transcribeAudio } from "@/src/server";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
	const language = new URL(request.url).searchParams.get("language");
	if (!isDictationLanguage(language)) {
		return Response.json({ message: "Unsupported dictation language" }, { status: 400 });
	}
	const { url, model } = resolveDictation(settingsStore.readSettings()?.dictation, dictationEnvDefaults(process.env));
	if (!url) return Response.json({ message: DICTATION_NO_ADDRESS }, { status: 503 });
	const audio = await request.arrayBuffer();
	const result = await transcribeAudio({
		audio,
		language,
		url,
		model,
		apiKey: process.env.LH_STT_API_KEY?.trim() || undefined,
	});
	return result.ok
		? Response.json({ text: result.text })
		: Response.json({ message: result.message }, { status: result.status });
}

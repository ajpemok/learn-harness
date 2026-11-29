import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import {
	DEFAULT_STT_MODEL,
	DICTATION_NO_ADDRESS,
	DICTATION_UNREACHABLE,
	dictationBaseLanguage,
	dictationServerError,
	pcmToWav,
} from "../src/core/dictation.ts";
import { sanitizeUserSettings } from "../src/core/settings.ts";
import { dictationEnvDefaults, resolveDictation, resolveSettings } from "../src/core/settings-resolution.ts";
import { parseDictationSettingsBody } from "../src/server/settings-body.ts";
import { transcribeAudio } from "../src/server/stt.ts";

const testData = mkdtempSync(path.join(tmpdir(), "lh-dictation-local-"));
process.env.LH_DATA_DIR = testData;
const ENV_KEYS = ["LH_STT_URL", "LH_STT_MODEL", "LH_STT_API_KEY"] as const;
const priorEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
for (const key of ENV_KEYS) delete process.env[key];
after(() => {
	for (const key of ENV_KEYS) {
		if (priorEnv[key] === undefined) delete process.env[key];
		else process.env[key] = priorEnv[key];
	}
	rmSync(testData, { recursive: true, force: true });
});
const { readSettings, writeSettings } = await import("../src/store/settings.ts");

/** One request the fake transcription server received. */
interface Received {
	path: string;
	authorization: string | undefined;
	fields: Map<string, FormDataEntryValue>;
}

/** A loopback OpenAI-compatible transcription server; `reply` decides each answer. */
async function fakeServer(reply: (res: import("node:http").ServerResponse) => void = (res) => {
	res.writeHead(200, { "Content-Type": "application/json" });
	res.end(JSON.stringify({ text: " Hello there. " }));
}) {
	const received: Received[] = [];
	const read = async (req: IncomingMessage) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		const form = await new Response(Buffer.concat(chunks), { headers: { "Content-Type": req.headers["content-type"]! } }).formData();
		received.push({ path: req.url!, authorization: req.headers.authorization, fields: new Map(form.entries()) });
	};
	const server: Server = createServer((req, res) => { void read(req).then(() => reply(res)); });
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}/v1`,
		received,
		close: () => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }),
	};
}

let servers: { close: () => Promise<void> }[] = [];
afterEach(async () => {
	await Promise.all(servers.map((server) => server.close()));
	servers = [];
	for (const key of ENV_KEYS) delete process.env[key];
});
async function started(reply?: Parameters<typeof fakeServer>[0]) {
	const server = await fakeServer(reply);
	servers.push(server);
	return server;
}

const AUDIO = pcmToWav([new Int16Array([1, -1, 2, -2])]).buffer;

describe("WAV wrapping", () => {
	it("writes a 44-byte PCM header and the samples for 16 kHz mono 16-bit", () => {
		const wav = pcmToWav([new Int16Array([0, 1000, -1000]), new Int16Array([32767, -32768])]);
		assert.equal(wav.byteLength, 44 + 5 * 2);
		const view = new DataView(wav.buffer);
		const text = (offset: number) => String.fromCharCode(...wav.subarray(offset, offset + 4));
		assert.equal(text(0), "RIFF");
		assert.equal(view.getUint32(4, true), 36 + 10);
		assert.equal(text(8), "WAVE");
		assert.equal(text(12), "fmt ");
		assert.equal(view.getUint32(16, true), 16);
		assert.equal(view.getUint16(20, true), 1, "PCM");
		assert.equal(view.getUint16(22, true), 1, "mono");
		assert.equal(view.getUint32(24, true), 16_000);
		assert.equal(view.getUint32(28, true), 32_000, "byte rate");
		assert.equal(view.getUint16(32, true), 2, "block align");
		assert.equal(view.getUint16(34, true), 16, "bits per sample");
		assert.equal(text(36), "data");
		assert.equal(view.getUint32(40, true), 10);
		assert.deepEqual([...new Int16Array(wav.buffer, 44)], [0, 1000, -1000, 32767, -32768]);
	});

	it("accepts frames that are views into a larger buffer", () => {
		const backing = new Int16Array([9, 7, 8, 9]);
		const wav = pcmToWav([backing.subarray(1, 3)]);
		assert.equal(wav.byteLength, 48);
		assert.deepEqual([...new Int16Array(wav.buffer, 44)], [7, 8]);
	});
});

describe("Local Server configuration", () => {
	it("sends the base language and nothing for Multilingual", () => {
		assert.equal(dictationBaseLanguage("en-AU"), "en");
		assert.equal(dictationBaseLanguage("zh-HK"), "zh");
		assert.equal(dictationBaseLanguage("es-419"), "es");
		assert.equal(dictationBaseLanguage("pl"), "pl");
		assert.equal(dictationBaseLanguage("multi"), undefined);
	});

	it("defaults to Deepgram without LH_STT_URL and to Local Server when only LH_STT_URL is set", () => {
		assert.deepEqual(dictationEnvDefaults({}), { service: "deepgram", url: "", model: DEFAULT_STT_MODEL });
		assert.deepEqual(dictationEnvDefaults({ LH_STT_URL: "http://192.168.1.10:8000/v1/" }), {
			service: "local", url: "http://192.168.1.10:8000/v1", model: "whisper-1",
		});
		assert.equal(dictationEnvDefaults({ LH_STT_URL: "ftp://192.168.1.10/v1" }).service, "deepgram", "a non-http address counts as unset");
		assert.equal(dictationEnvDefaults({ LH_STT_MODEL: " large-v3 " }).model, "large-v3");
		assert.equal(resolveDictation(undefined).service, "deepgram");
	});

	it("a filled-in Settings field overrides the environment and an empty one falls back", () => {
		const env = dictationEnvDefaults({ LH_STT_URL: "http://env:8000/v1", LH_STT_MODEL: "env-model" });
		assert.deepEqual(resolveDictation({}, env), { language: "en", service: "local", url: "http://env:8000/v1", model: "env-model" });
		assert.deepEqual(resolveDictation({ language: "pl", service: "deepgram", url: "http://site:9000", model: "site-model" }, env), {
			language: "pl", service: "deepgram", url: "http://site:9000", model: "site-model",
		});
		assert.equal(resolveDictation({ service: "local" }, dictationEnvDefaults({})).url, "");
		assert.equal(resolveSettings({ version: 1, dictation: { language: "fr", service: "local" } }).dictation.language, "fr");
	});

	it("stored fields are kept or dropped one by one", () => {
		const record = sanitizeUserSettings({ version: 1, dictation: { language: "xx", service: "local", url: "http://host:8000/v1/", model: " m " } });
		assert.deepEqual(record?.dictation, { service: "local", url: "http://host:8000/v1", model: "m" });
		const bad = sanitizeUserSettings({ version: 1, dictation: { language: "pl", service: "other", url: "file:///etc", model: "" } });
		assert.deepEqual(bad?.dictation, { language: "pl" });
	});

	it("the settings body accepts the three fields and rejects bad values", () => {
		assert.deepEqual(parseDictationSettingsBody({ language: "pl", service: "local", url: " https://stt.example/v1/ ", model: " whisper-1 " }), {
			ok: true, settings: { language: "pl", service: "local", url: "https://stt.example/v1", model: "whisper-1" },
		});
		for (const url of ["ftp://host/v1", "file:///tmp", "192.168.1.10:8000", "javascript:alert(1)", "", 3, null]) {
			assert.deepEqual(parseDictationSettingsBody({ url }), { ok: false, error: "Server address must be an http or https URL" }, String(url));
		}
		for (const service of ["openai", "", null]) assert.equal(parseDictationSettingsBody({ service }).ok, false);
		for (const model of ["", "  ", 3]) assert.equal(parseDictationSettingsBody({ model }).ok, false);
	});
});

describe("forwarding to the transcription server", () => {
	it("posts the WAV as multipart with model, json format, base language and the bearer key", async () => {
		const server = await started();
		const result = await transcribeAudio({ audio: AUDIO, language: "en-AU", url: server.url, model: "large-v3", apiKey: "secret-key" });
		assert.deepEqual(result, { ok: true, text: "Hello there." });
		const [request] = server.received;
		assert.equal(request!.path, "/v1/audio/transcriptions");
		assert.equal(request!.authorization, "Bearer secret-key");
		assert.deepEqual([...request!.fields.keys()].sort(), ["file", "language", "model", "response_format"]);
		assert.equal(request!.fields.get("model"), "large-v3");
		assert.equal(request!.fields.get("response_format"), "json");
		assert.equal(request!.fields.get("language"), "en");
		const file = request!.fields.get("file") as File;
		assert.equal(file.type, "audio/wav");
		assert.deepEqual(new Uint8Array(await file.arrayBuffer()), new Uint8Array(AUDIO));
	});

	it("sends no language for Multilingual and no Authorization header without a key", async () => {
		const server = await started();
		await transcribeAudio({ audio: AUDIO, language: "multi", url: server.url, model: "whisper-1" });
		assert.equal(server.received[0]!.fields.has("language"), false);
		assert.equal(server.received[0]!.authorization, undefined);
	});

	it("a trailing slash on the address does not double the slash", async () => {
		const server = await started();
		await transcribeAudio({ audio: AUDIO, language: "pl", url: `${server.url}/`, model: "whisper-1" });
		assert.equal(server.received[0]!.path, "/v1/audio/transcriptions");
	});

	it("refuses addresses that are not http or https without sending anything", async () => {
		for (const url of ["ftp://127.0.0.1/v1", "file:///tmp/v1", "", "not a url"]) {
			assert.deepEqual(await transcribeAudio({ audio: AUDIO, language: "en", url, model: "m" }), { ok: false, status: 503, message: DICTATION_NO_ADDRESS });
		}
	});

	it("an unreachable server and a passed deadline say the server is not reachable", async () => {
		const closed = await fakeServer();
		await closed.close();
		assert.deepEqual(await transcribeAudio({ audio: AUDIO, language: "en", url: closed.url, model: "m" }), { ok: false, status: 502, message: DICTATION_UNREACHABLE });
		const silent = await started(() => {});
		const started_ = Date.now();
		assert.deepEqual(await transcribeAudio({ audio: AUDIO, language: "en", url: silent.url, model: "m", timeoutMs: 150 }), { ok: false, status: 502, message: DICTATION_UNREACHABLE });
		assert.ok(Date.now() - started_ < 5_000);
		const stalled = await started((res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.write('{"text":'); });
		assert.deepEqual(await transcribeAudio({ audio: AUDIO, language: "en", url: stalled.url, model: "m", timeoutMs: 150 }), { ok: false, status: 502, message: DICTATION_UNREACHABLE });
	});

	it("a non-success status or a reply without text reports the status", async () => {
		const failing = await started((res) => { res.writeHead(500); res.end("boom"); });
		assert.deepEqual(await transcribeAudio({ audio: AUDIO, language: "en", url: failing.url, model: "m" }), { ok: false, status: 502, message: dictationServerError(500) });
		assert.equal(dictationServerError(500), "Dictation server returned an error (500)");
		const textless = await started((res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ result: "hi" })); });
		assert.deepEqual(await transcribeAudio({ audio: AUDIO, language: "en", url: textless.url, model: "m" }), { ok: false, status: 502, message: dictationServerError(200) });
		const garbled = await started((res) => { res.writeHead(200); res.end("not json"); });
		assert.deepEqual(await transcribeAudio({ audio: AUDIO, language: "en", url: garbled.url, model: "m" }), { ok: false, status: 502, message: dictationServerError(200) });
	});

	it("an empty transcript is a success with empty text", async () => {
		const silent = await started((res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ text: "  " })); });
		assert.deepEqual(await transcribeAudio({ audio: AUDIO, language: "en", url: silent.url, model: "m" }), { ok: true, text: "" });
	});
});

describe("the transcribe and settings routes", () => {
	let POST: (request: Request) => Promise<Response>;
	let GET: () => Promise<Response>;
	let PUT: (request: Request, ctx: { params: Promise<{ section: string }> }) => Promise<Response>;
	before(async () => {
		({ POST } = await import("../app/api/stt/transcribe/route.ts"));
		({ GET } = await import("../app/api/settings/route.ts"));
		({ PUT } = await import("../app/api/settings/[section]/route.ts"));
	});
	const transcribe = (language = "en-AU") => POST(new Request(`http://localhost/api/stt/transcribe?language=${language}`, {
		method: "POST", headers: { "Content-Type": "audio/wav" }, body: AUDIO,
	}));
	const putDictation = (body: unknown) => PUT(new Request("http://localhost/api/settings/dictation", {
		method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
	}), { params: Promise.resolve({ section: "dictation" }) });

	it("uses the environment address, model and key, and never returns the key", async () => {
		writeSettings({ version: 1 });
		const server = await started();
		process.env.LH_STT_URL = `${server.url}/`;
		process.env.LH_STT_MODEL = "env-model";
		process.env.LH_STT_API_KEY = "never-to-browser";
		const ok = await transcribe();
		assert.equal(ok.status, 200);
		const okText = await ok.text();
		assert.deepEqual(JSON.parse(okText), { text: "Hello there." });
		assert.equal(server.received[0]!.path, "/v1/audio/transcriptions");
		assert.equal(server.received[0]!.authorization, "Bearer never-to-browser");
		assert.equal(server.received[0]!.fields.get("model"), "env-model");
		assert.equal(server.received[0]!.fields.get("language"), "en");

		const settings = await (await GET()).text();
		assert.deepEqual(JSON.parse(settings).dictationDefaults, { service: "local", url: server.url, model: "env-model" });
		await server.close();
		const unreachable = await transcribe();
		assert.equal(unreachable.status, 502);
		const unreachableText = await unreachable.text();
		assert.deepEqual(JSON.parse(unreachableText), { message: DICTATION_UNREACHABLE });
		for (const body of [okText, settings, unreachableText]) assert.equal(body.includes("never-to-browser"), false);
	});

	it("Settings override the environment address and model", async () => {
		const envServer = await started();
		const siteServer = await started();
		process.env.LH_STT_URL = envServer.url;
		assert.equal((await putDictation({ language: "pl", service: "local", url: siteServer.url, model: "site-model" })).status, 200);
		assert.deepEqual(readSettings()?.dictation, { language: "pl", service: "local", url: siteServer.url, model: "site-model" });
		assert.equal((await transcribe("multi")).status, 200);
		assert.equal(envServer.received.length, 0);
		assert.equal(siteServer.received[0]!.fields.get("model"), "site-model");
		assert.equal(siteServer.received[0]!.fields.has("language"), false);
		assert.equal(siteServer.received[0]!.authorization, undefined);
	});

	it("without an address from either source it asks for one", async () => {
		writeSettings({ version: 1, dictation: { service: "local" } });
		const res = await transcribe();
		assert.equal(res.status, 503);
		assert.deepEqual(await res.json(), { message: DICTATION_NO_ADDRESS });
		assert.equal((await transcribe("xx")).status, 400);
	});

	it("the settings PUT stores the fields beside the language and rejects a bad address without writing", async () => {
		writeSettings({ version: 1, general: { autoUpdate: false }, dictation: { language: "fr" } });
		const rejected = await putDictation({ language: "fr", url: "ftp://host/v1" });
		assert.equal(rejected.status, 400);
		assert.deepEqual(await rejected.json(), { error: "Server address must be an http or https URL" });
		assert.deepEqual(readSettings(), { version: 1, general: { autoUpdate: false }, dictation: { language: "fr" } });
		assert.equal((await putDictation({ language: "fr", service: "deepgram", model: "m" })).status, 200);
		assert.deepEqual(readSettings(), { version: 1, general: { autoUpdate: false }, dictation: { language: "fr", service: "deepgram", model: "m" } });
		assert.equal((await putDictation({ service: "cloud" })).status, 400);
	});
});

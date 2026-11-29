import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { after, afterEach, before, describe, it } from "node:test";
import {
	DEFAULT_STT_MODEL,
	DICTATION_NO_ADDRESS,
	DICTATION_UNREACHABLE,
	dictationBaseLanguage,
	dictationServerError,
	isDictationWav,
	LOCAL_DICTATION_MAX_SAMPLES,
	LOCAL_DICTATION_MAX_WAV_BYTES,
	pcmToWav,
} from "../src/core/dictation.ts";
import { sanitizeUserSettings } from "../src/core/settings.ts";
import { dictationEnvDefaults, resolveDictation, resolveSettings } from "../src/core/settings-resolution.ts";
import { mergeDictationSettings, parseDictationSettingsBody } from "../src/server/settings-body.ts";
import { STT_REPLY_MAX_BYTES, sttReachable, sttTarget, transcribeAudio } from "../src/server/stt.ts";

const testData = mkdtempSync(path.join(tmpdir(), "lh-dictation-local-"));
process.env.LH_DATA_DIR = testData;
// No real key store and no real key: the token route must never reach Deepgram here.
process.env.LH_AUTH_FILE = path.join(testData, "auth.json");
const ENV_KEYS = ["LH_STT_URL", "LH_STT_MODEL", "LH_STT_API_KEY", "DEEPGRAM_API_KEY"] as const;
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
	method: string;
	path: string;
	authorization: string | undefined;
	fields: Map<string, FormDataEntryValue>;
}

/** A loopback OpenAI-compatible transcription server; `reply` decides each answer. */
async function fakeServer(reply: (res: ServerResponse, req: IncomingMessage) => void = (res) => {
	res.writeHead(200, { "Content-Type": "application/json" });
	res.end(JSON.stringify({ text: " Hello there. " }));
}) {
	const received: Received[] = [];
	const read = async (req: IncomingMessage) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		const type = req.headers["content-type"];
		const fields = type
			? new Map((await new Response(Buffer.concat(chunks), { headers: { "Content-Type": type } }).formData()).entries())
			: new Map<string, FormDataEntryValue>();
		received.push({ method: req.method!, path: req.url!, authorization: req.headers.authorization, fields });
	};
	const server: Server = createServer((req, res) => { void read(req).then(() => reply(res, req), () => {}); });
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

const AUDIO = pcmToWav([new Int16Array([1, -1, 2, -2])]);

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

	it("refuses PCM with an odd number of bytes", () => {
		assert.throws(() => pcmToWav([new Uint8Array(3)]), RangeError);
		assert.throws(() => pcmToWav([new Int16Array([1]), new Uint8Array(1)]), RangeError);
	});

	it("recognises its own header and rejects anything else", () => {
		assert.equal(isDictationWav(AUDIO), true);
		assert.equal(isDictationWav(pcmToWav([])), true);
		assert.equal(isDictationWav(AUDIO.subarray(0, 43)), false, "shorter than the header");
		const riff = AUDIO.slice();
		riff[0] = 0x58;
		assert.equal(isDictationWav(riff), false, "no RIFF");
		const wave = AUDIO.slice();
		wave[8] = 0x58;
		assert.equal(isDictationWav(wave), false, "no WAVE");
		const odd = new Uint8Array(AUDIO.byteLength + 1);
		odd.set(AUDIO);
		new DataView(odd.buffer).setUint32(40, AUDIO.byteLength - 43, true);
		assert.equal(isDictationWav(odd), false, "an odd data length");
		const short = AUDIO.slice();
		new DataView(short.buffer).setUint32(40, 2, true);
		assert.equal(isDictationWav(short), false, "a data length unlike the body");
		for (const [name, change] of unlikeTheBrowser) assert.equal(isDictationWav(change(AUDIO)), false, name);
	});
});

/** Headers that differ from the WAV the browser writes in one field each. */
const unlikeTheBrowser: [string, (wav: Uint8Array) => Uint8Array][] = [
	["a RIFF size unlike the body", (wav) => edited(wav, (view) => view.setUint32(4, wav.byteLength, true))],
	["a fmt chunk that is not 16 bytes", (wav) => edited(wav, (view) => view.setUint32(16, 18, true))],
	["IEEE float format", (wav) => edited(wav, (view) => view.setUint16(20, 3, true))],
	["two channels", (wav) => edited(wav, (view) => { view.setUint16(22, 2, true); view.setUint32(28, 64_000, true); view.setUint16(32, 4, true); })],
	["44,100 Hz", (wav) => edited(wav, (view) => { view.setUint32(24, 44_100, true); view.setUint32(28, 88_200, true); })],
	["8 bits per sample", (wav) => edited(wav, (view) => { view.setUint16(34, 8, true); view.setUint32(28, 16_000, true); view.setUint16(32, 1, true); })],
	["a byte rate unlike 16 kHz mono 16-bit", (wav) => edited(wav, (view) => view.setUint32(28, 16_000, true))],
	["a block align unlike mono 16-bit", (wav) => edited(wav, (view) => view.setUint16(32, 4, true))],
	["no fmt chunk", (wav) => { const copy = wav.slice(); copy.set([0x4c, 0x49, 0x53, 0x54], 12); return copy; }],
];

function edited(wav: Uint8Array, change: (view: DataView) => void): Uint8Array {
	const copy = wav.slice();
	change(new DataView(copy.buffer));
	return copy;
}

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
		assert.equal(dictationEnvDefaults({ LH_STT_URL: "ftp://192.168.1.10/v1" }).url, "");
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

	it("the settings body accepts the fields and null, and rejects bad values", () => {
		assert.deepEqual(parseDictationSettingsBody({ language: "pl", service: "local", url: " https://stt.example/v1/ ", model: " whisper-1 " }), {
			ok: true, settings: { language: "pl", service: "local", url: "https://stt.example/v1", model: "whisper-1" },
		});
		assert.deepEqual(parseDictationSettingsBody({ language: null, service: null, url: null, model: null }), {
			ok: true, settings: { language: null, service: null, url: null, model: null },
		});
		for (const url of ["ftp://host/v1", "file:///tmp", "192.168.1.10:8000", "javascript:alert(1)", "", 3]) {
			assert.deepEqual(parseDictationSettingsBody({ url }), { ok: false, error: "Server address must be an http or https URL" }, String(url));
		}
		for (const service of ["openai", "", 3]) {
			assert.deepEqual(parseDictationSettingsBody({ service }), { ok: false, error: "Unsupported dictation service" });
		}
		for (const model of ["", "  ", 3]) {
			assert.deepEqual(parseDictationSettingsBody({ model }), { ok: false, error: "Model must be a non-empty name" });
		}
	});

	it("a write merges by field: present sets, null clears, absent keeps", () => {
		const stored = { language: "fr", service: "local", url: "http://site:9000/v1", model: "small" } as const;
		assert.deepEqual(mergeDictationSettings(stored, { language: "pl" }), { ...stored, language: "pl" });
		assert.deepEqual(mergeDictationSettings(stored, { url: null, model: "large" }), { language: "fr", service: "local", model: "large" });
		assert.deepEqual(mergeDictationSettings(undefined, { service: null }), {});
	});

	it("the key goes only to the address LH_STT_URL sets", () => {
		const env = { LH_STT_URL: "http://env:8000/v1/", LH_STT_API_KEY: " secret " };
		assert.deepEqual(sttTarget(undefined, env), { service: "local", url: "http://env:8000/v1", model: DEFAULT_STT_MODEL, apiKey: "secret" });
		assert.equal(sttTarget({ url: "http://env:8000/v1" }, env).apiKey, "secret", "the same address after normalisation");
		assert.equal(sttTarget({ url: "http://site:9000/v1" }, env).apiKey, undefined);
		assert.equal(sttTarget({ url: "http://site:9000/v1" }, { LH_STT_API_KEY: "secret" }).apiKey, undefined, "no LH_STT_URL");
		assert.equal(sttTarget(undefined, { LH_STT_URL: "ftp://env/v1", LH_STT_API_KEY: "secret" }).apiKey, undefined);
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
		assert.deepEqual(new Uint8Array(await file.arrayBuffer()), AUDIO);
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

	it("does not follow a redirect and reports it as the server's error", async () => {
		const target = await started();
		const redirecting = await started((res) => { res.writeHead(307, { Location: `${target.url}/audio/transcriptions` }); res.end(); });
		assert.deepEqual(await transcribeAudio({ audio: AUDIO, language: "en", url: redirecting.url, model: "m" }), { ok: false, status: 502, message: dictationServerError(307) });
		assert.equal(target.received.length, 0, "the redirect target is never contacted");
	});

	it("reads at most 1 MiB of the reply", async () => {
		const reply = JSON.stringify({ text: "a".repeat(STT_REPLY_MAX_BYTES) });
		const declared = await started((res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(reply); });
		assert.deepEqual(await transcribeAudio({ audio: AUDIO, language: "en", url: declared.url, model: "m" }), { ok: false, status: 502, message: dictationServerError(200) });
		const chunked = await started((res) => {
			res.writeHead(200, { "Content-Type": "application/json", "Transfer-Encoding": "chunked" });
			res.write(reply.slice(0, 1000));
			res.end(reply.slice(1000));
		});
		assert.deepEqual(await transcribeAudio({ audio: AUDIO, language: "en", url: chunked.url, model: "m" }), { ok: false, status: 502, message: dictationServerError(200) });
		const fits = JSON.stringify({ text: "b".repeat(STT_REPLY_MAX_BYTES - 20) });
		const ok = await started((res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(fits); });
		assert.equal((await transcribeAudio({ audio: AUDIO, language: "en", url: ok.url, model: "m" })).ok, true);
	});

	it("an aborted incoming request aborts the upstream request", async () => {
		let closed!: () => void;
		const upstreamClosed = new Promise<void>((done) => { closed = done; });
		const hanging = await started((_res, req) => { req.socket.once("close", () => closed()); });
		const controller = new AbortController();
		const pending = transcribeAudio({ audio: AUDIO, language: "en", url: hanging.url, model: "m", signal: controller.signal });
		await new Promise((done) => setTimeout(done, 50));
		const at = Date.now();
		controller.abort();
		assert.deepEqual(await pending, { ok: false, status: 502, message: DICTATION_UNREACHABLE });
		await upstreamClosed;
		assert.ok(Date.now() - at < 5_000, "well before the 90-second deadline");
	});

	it("an empty transcript is a success with empty text", async () => {
		const silent = await started((res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ text: "  " })); });
		assert.deepEqual(await transcribeAudio({ audio: AUDIO, language: "en", url: silent.url, model: "m" }), { ok: true, text: "" });
	});
});

describe("the reachability check", () => {
	it("any HTTP reply to GET <address>/models counts as reachable, without following a redirect", async () => {
		const missing = await started((res) => { res.writeHead(404); res.end(); });
		assert.equal(await sttReachable({ url: `${missing.url}/` }), true);
		assert.deepEqual(missing.received.map(({ method, path }) => [method, path]), [["GET", "/v1/models"]]);
		const failing = await started((res) => { res.writeHead(500); res.end(); });
		assert.equal(await sttReachable({ url: failing.url }), true);
		const target = await started();
		const redirecting = await started((res) => { res.writeHead(302, { Location: `${target.url}/models` }); res.end(); });
		assert.equal(await sttReachable({ url: redirecting.url }), true);
		assert.equal(target.received.length, 0);
	});

	it("a network error or the 3-second deadline counts as unreachable", async () => {
		const closed = await fakeServer();
		await closed.close();
		assert.equal(await sttReachable({ url: closed.url }), false);
		const silent = await started(() => {});
		const at = Date.now();
		assert.equal(await sttReachable({ url: silent.url, timeoutMs: 150 }), false);
		assert.ok(Date.now() - at < 2_000);
		assert.equal(await sttReachable({ url: "ftp://127.0.0.1/v1" }), false);
	});
});

/** Serves the transcribe route handler over real HTTP, without the Next proxy.
 *  In the app the proxy buffers a request body, up to the 26 MiB
 *  `proxyClientMaxBodySize`, before the handler runs, so these requests show
 *  what the handler does with a body, not when a client still uploading sees
 *  the 413. */
async function routeServer(POST: (request: Request) => Promise<Response>) {
	const server = createServer((req, res) => {
		const headers = new Headers();
		for (const [name, value] of Object.entries(req.headers)) if (typeof value === "string") headers.set(name, value);
		const body = Readable.toWeb(req) as ReadableStream<Uint8Array>;
		void POST(new Request(`http://localhost${req.url}`, { method: req.method, headers, body, duplex: "half" } as RequestInit))
			.then(async (response) => {
				res.writeHead(response.status, Object.fromEntries(response.headers));
				res.end(Buffer.from(await response.arrayBuffer()));
			}, () => { res.destroy(); });
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	const { port } = server.address() as AddressInfo;
	servers.push({ close: () => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }) });
	/** Sends `bytes` (written in 1 MiB pieces) and resolves with the status and the bytes the client wrote before it. */
	return (headers: Record<string, string | number>, bytes: number, finish = true) => new Promise<{ status: number; body: unknown; written: number }>((resolve, reject) => {
		let written = 0;
		const req = httpRequest({ host: "127.0.0.1", port, method: "POST", path: "/api/stt/transcribe?language=en", headers }, (res) => {
			const chunks: Buffer[] = [];
			res.on("data", (chunk: Buffer) => chunks.push(chunk));
			res.on("end", () => {
				req.destroy();
				resolve({ status: res.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString() || "null"), written });
			});
		});
		req.on("error", (error) => { if (!req.destroyed) reject(error); });
		const piece = Buffer.alloc(1024 * 1024);
		const pump = () => {
			while (written < bytes) {
				const size = Math.min(piece.byteLength, bytes - written);
				written += size;
				if (!req.write(piece.subarray(0, size))) { req.once("drain", pump); return; }
			}
			if (finish) req.end();
		};
		pump();
	});
}

describe("the transcribe and settings routes", () => {
	let POST: (request: Request) => Promise<Response>;
	let GET_REACH: (request: Request) => Promise<Response>;
	let GET: () => Promise<Response>;
	let GET_TOKEN: () => Promise<Response>;
	let PUT: (request: Request, ctx: { params: Promise<{ section: string }> }) => Promise<Response>;
	before(async () => {
		({ POST, GET: GET_REACH } = await import("../app/api/stt/transcribe/route.ts"));
		({ GET } = await import("../app/api/settings/route.ts"));
		({ GET: GET_TOKEN } = await import("../app/api/stt/token/route.ts"));
		({ PUT } = await import("../app/api/settings/[section]/route.ts"));
	});
	const transcribe = (language = "en-AU", init: RequestInit = {}) => POST(new Request(`http://localhost/api/stt/transcribe?language=${language}`, {
		method: "POST", headers: { "Content-Type": "audio/wav" }, body: AUDIO, ...init,
	}));
	const reach = () => GET_REACH(new Request("http://localhost/api/stt/transcribe"));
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

	it("a Server Address from Settings receives no key, for the upload and the reachability check", async () => {
		const envServer = await started();
		const siteServer = await started();
		process.env.LH_STT_URL = `${envServer.url}/`;
		process.env.LH_STT_API_KEY = "env-only";
		writeSettings({ version: 1, dictation: { service: "local", url: siteServer.url } });
		assert.equal((await transcribe()).status, 200);
		assert.equal((await reach()).status, 204);
		assert.deepEqual(siteServer.received.map(({ method, authorization }) => [method, authorization]), [["POST", undefined], ["GET", undefined]]);
		// The same address as LH_STT_URL, stored in Settings, is still the environment's address.
		writeSettings({ version: 1, dictation: { service: "local", url: envServer.url } });
		assert.equal((await transcribe()).status, 200);
		assert.equal((await reach()).status, 204);
		assert.deepEqual(envServer.received.map(({ method, authorization }) => [method, authorization]), [["POST", "Bearer env-only"], ["GET", "Bearer env-only"]]);
	});

	it("Settings override the environment address and model", async () => {
		const envServer = await started();
		const siteServer = await started();
		process.env.LH_STT_URL = envServer.url;
		writeSettings({ version: 1 });
		assert.equal((await putDictation({ language: "pl", service: "local", url: siteServer.url, model: "site-model" })).status, 200);
		assert.deepEqual(readSettings()?.dictation, { language: "pl", service: "local", url: siteServer.url, model: "site-model" });
		assert.equal((await transcribe("multi")).status, 200);
		assert.equal(envServer.received.length, 0);
		assert.equal(siteServer.received[0]!.fields.get("model"), "site-model");
		assert.equal(siteServer.received[0]!.fields.has("language"), false);
	});

	it("without an address from either source it asks for one", async () => {
		writeSettings({ version: 1, dictation: { service: "local" } });
		const res = await transcribe();
		assert.equal(res.status, 503);
		assert.deepEqual(await res.json(), { message: DICTATION_NO_ADDRESS });
		assert.equal((await transcribe("xx")).status, 400);
		const check = await reach();
		assert.equal(check.status, 503);
		assert.deepEqual(await check.json(), { message: DICTATION_NO_ADDRESS });
	});

	it("GET answers 204 when the speech server replies and 502 when it does not", async () => {
		const server = await started((res) => { res.writeHead(401); res.end(); });
		writeSettings({ version: 1, dictation: { service: "local", url: server.url } });
		const ok = await reach();
		assert.equal(ok.status, 204);
		assert.equal(await ok.text(), "");
		await server.close();
		const down = await reach();
		assert.equal(down.status, 502);
		assert.deepEqual(await down.json(), { message: DICTATION_UNREACHABLE });
	});

	it("accepts only audio/wav", async () => {
		const server = await started();
		writeSettings({ version: 1, dictation: { service: "local", url: server.url } });
		for (const type of ["application/octet-stream", "audio/webm", "text/plain", ""]) {
			const res = await transcribe("en", { headers: type ? { "Content-Type": type } : {} });
			assert.equal(res.status, 415, type);
		}
		assert.equal((await transcribe("en", { headers: { "Content-Type": "Audio/WAV" } })).status, 200, "the media type is case-insensitive");
		assert.equal(server.received.length, 1);
	});

	it("rejects a body that is not the browser's 16 kHz mono 16-bit PCM WAV with 400", async () => {
		const server = await started();
		writeSettings({ version: 1, dictation: { service: "local", url: server.url } });
		const noRiff = AUDIO.slice();
		noRiff[0] = 0;
		const odd = new Uint8Array(AUDIO.byteLength + 1);
		odd.set(AUDIO);
		new DataView(odd.buffer).setUint32(40, AUDIO.byteLength - 43, true);
		const bodies: [string, Uint8Array][] = [["no RIFF", noRiff], ["an odd data length", odd], ["10 bytes", new Uint8Array(10)], ["empty", new Uint8Array()],
			...unlikeTheBrowser.map(([name, change]): [string, Uint8Array] => [name, change(AUDIO)])];
		for (const [name, body] of bodies) {
			const res = await transcribe("en", { body: body as Uint8Array<ArrayBuffer> });
			assert.equal(res.status, 400, name);
			assert.deepEqual(await res.json(), { message: "Dictation recording is not a 16 kHz mono 16-bit WAV" }, name);
		}
		assert.equal(server.received.length, 0);
	});

	it("rejects a declared length over the cap or unlike the body with 413", async () => {
		const server = await started();
		writeSettings({ version: 1, dictation: { service: "local", url: server.url } });
		assert.equal(LOCAL_DICTATION_MAX_WAV_BYTES, 44 + 9_600_000 * 2);
		assert.equal(LOCAL_DICTATION_MAX_SAMPLES, 9_600_000);
		const over = await transcribe("en", { headers: { "Content-Type": "audio/wav", "Content-Length": String(LOCAL_DICTATION_MAX_WAV_BYTES + 1) } });
		assert.equal(over.status, 413);
		const unlike = await transcribe("en", { headers: { "Content-Type": "audio/wav", "Content-Length": String(AUDIO.byteLength + 2) } });
		assert.equal(unlike.status, 413);
		assert.equal(server.received.length, 0);
	});

	it("served over HTTP without the proxy, the handler answers 413 to a declared or an actual body above the cap; called directly, it accepts one at the cap", async () => {
		const server = await started();
		writeSettings({ version: 1, dictation: { service: "local", url: server.url } });
		const send = await routeServer(POST);
		const declared = await send({ "Content-Type": "audio/wav", "Content-Length": LOCAL_DICTATION_MAX_WAV_BYTES + 1 }, 1024 * 1024, false);
		assert.equal(declared.status, 413);
		assert.ok(declared.written < LOCAL_DICTATION_MAX_WAV_BYTES, "the 413 came back before the client had sent a body of the declared size");
		const actual = await send({ "Content-Type": "audio/wav", "Transfer-Encoding": "chunked" }, LOCAL_DICTATION_MAX_WAV_BYTES + 1);
		assert.equal(actual.status, 413);
		const atCap = pcmToWav([new Int16Array(LOCAL_DICTATION_MAX_SAMPLES)]);
		assert.equal(atCap.byteLength, LOCAL_DICTATION_MAX_WAV_BYTES);
		assert.equal(server.received.length, 0, "nothing oversized reaches the speech server");
		const res = await POST(new Request("http://localhost/api/stt/transcribe?language=en", { method: "POST", headers: { "Content-Type": "audio/wav" }, body: atCap }));
		assert.equal(res.status, 200, "a recording of exactly 10 minutes is accepted");
	});

	it("the settings PUT merges by field, so an older client's language save keeps the rest", async () => {
		writeSettings({ version: 1, general: { autoUpdate: false }, dictation: { language: "fr", service: "local", url: "http://site:9000/v1", model: "small" } });
		const rejected = await putDictation({ url: "ftp://host/v1" });
		assert.equal(rejected.status, 400);
		assert.deepEqual(await rejected.json(), { error: "Server address must be an http or https URL" });
		assert.equal((await putDictation({ language: "pl" })).status, 200);
		assert.deepEqual(readSettings(), { version: 1, general: { autoUpdate: false }, dictation: { language: "pl", service: "local", url: "http://site:9000/v1", model: "small" } });
		const cleared = await putDictation({ url: null });
		assert.equal(cleared.status, 200);
		assert.deepEqual((await cleared.json()).settings.dictation, { language: "pl", service: "local", model: "small" });
		assert.equal((await putDictation({ service: "deepgram", model: null })).status, 200);
		assert.deepEqual(readSettings()?.dictation, { language: "pl", service: "deepgram" });
		assert.equal((await putDictation({ service: "cloud" })).status, 400);
		assert.deepEqual(readSettings()?.dictation, { language: "pl", service: "deepgram" });
	});

	it("the token route answers 204 for Local Server and keeps the keyless 503 for Deepgram", async () => {
		writeSettings({ version: 1, dictation: { service: "local", url: "http://site:9000/v1" } });
		const stored = await GET_TOKEN();
		assert.equal(stored.status, 204);
		assert.equal(await stored.text(), "");
		writeSettings({ version: 1 });
		process.env.LH_STT_URL = "http://env:8000/v1";
		assert.equal((await GET_TOKEN()).status, 204, "the environment default");
		writeSettings({ version: 1, dictation: { service: "deepgram" } });
		const keyless = await GET_TOKEN();
		assert.equal(keyless.status, 503);
		assert.match((await keyless.json()).message, /^No DEEPGRAM_API_KEY/);
		delete process.env.LH_STT_URL;
		writeSettings({ version: 1 });
		assert.equal((await GET_TOKEN()).status, 503);
	});
});

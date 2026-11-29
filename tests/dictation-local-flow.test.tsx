import React, { act } from "react";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { parseHTML } from "linkedom";
import { useDictation, type Dictation } from "../components/dictation.tsx";
import { notifySettingsSaved } from "../components/settings-signal.ts";
import { useDictationLanguage } from "../components/dictation-preference.ts";
import {
	DICTATION_NO_ADDRESS,
	DICTATION_TIME_LIMIT,
	LOCAL_DICTATION_MAX_SAMPLES,
	type DictationDefaults,
	type UserSettings,
} from "../src/core/index.ts";

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => { resolve = done; });
	return { promise, resolve };
}

class Socket extends EventTarget {
	static CONNECTING = 0;
	static OPEN = 1;
	static all: Socket[] = [];
	readyState = Socket.CONNECTING;
	sent: unknown[] = [];
	constructor(readonly url: string, readonly protocols: string[]) { super(); Socket.all.push(this); }
	send(data: unknown) { this.sent.push(data); }
	close() { this.readyState = 3; }
	open() { this.readyState = Socket.OPEN; this.dispatchEvent(new Event("open")); }
	end(code = 1000) { this.close(); this.dispatchEvent(Object.assign(new Event("close"), { code })); }
	final(text: string) {
		this.dispatchEvent(Object.assign(new Event("message"), {
			data: JSON.stringify({ type: "Results", is_final: true, channel: { alternatives: [{ transcript: text }] } }),
		}));
	}
}

class AudioGraph {
	state = "running";
	destination = {};
	audioWorklet = { addModule: async () => {} };
	createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
}
class Worklet {
	static all: Worklet[] = [];
	port: { onmessage?: (event: { data: unknown }) => void } = {};
	constructor() { Worklet.all.push(this); }
	connect() {}
	disconnect() {}
	audio(samples: Int16Array) { this.port.onmessage?.({ data: { type: "audio", buffer: samples } }); }
}

interface Sent { url: string; init: RequestInit }

const SITE = "http://192.168.1.10:8000/v1";

const globals = globalThis as Record<string, unknown>;
let restore: (() => void) | undefined;
let dispose: (() => Promise<void>) | undefined;

async function fixture(dictation: UserSettings["dictation"], defaults?: DictationDefaults) {
	const dom = parseHTML("<html><body><div id='root'></div></body></html>");
	const state = {
		record: { version: 1, dictation } as UserSettings,
		tokens: 0,
		transcribes: [] as Sent[],
		reply: undefined as Promise<Response> | undefined,
		appends: [] as string[],
	};
	Socket.all = [];
	Worklet.all = [];
	const previous = new Map<string, PropertyDescriptor | undefined>();
	for (const [key, value] of Object.entries({
		React, window: dom.window, document: dom.document, CustomEvent: dom.window.CustomEvent,
		navigator: { userAgent: "", platform: "", mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) } },
		WebSocket: Socket, AudioContext: AudioGraph, AudioWorkletNode: Worklet,
		IS_REACT_ACT_ENVIRONMENT: true,
		fetch: async (url: string, init: RequestInit = {}) => {
			if (url === "/api/stt/token") { state.tokens++; return Response.json({ token: "test-token" }); }
			if (url === "/api/settings") return Response.json({ settings: state.record, ...(defaults ? { dictationDefaults: defaults } : {}) });
			assert.match(url, /^\/api\/stt\/transcribe\?language=/);
			state.transcribes.push({ url, init });
			const reply = state.reply ?? Promise.resolve(Response.json({ text: "Hello there." }));
			state.reply = undefined;
			return new Promise<Response>((resolve, reject) => {
				init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
				void reply.then(resolve);
			});
		},
	})) {
		previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	restore = () => {
		for (const [key, descriptor] of previous) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else delete globals[key];
		}
	};
	const { createRoot } = await import("react-dom/client");
	let latest!: Dictation;
	let setting!: ReturnType<typeof useDictationLanguage>;
	function Harness() {
		latest = useDictation({ append: (text) => state.appends.push(text) });
		setting = useDictationLanguage();
		return null;
	}
	const root = createRoot(document.getElementById("root")!);
	await act(async () => { root.render(<Harness />); });
	// Each fixture is a new server record; drop the previous fixture's cache.
	if (setting.language !== undefined) await act(async () => { notifySettingsSaved("dictation"); });
	dispose = async () => { await act(async () => { root.unmount(); }); };
	return { state, get dictation() { return latest; } };
}

afterEach(async () => { await dispose?.(); restore?.(); dispose = undefined; restore = undefined; });

async function record(f: Awaited<ReturnType<typeof fixture>>, ...frames: Int16Array[]) {
	await act(async () => { f.dictation.toggle(); });
	assert.equal(f.dictation.phase, "recording");
	const worklet = Worklet.all.at(-1)!;
	await act(async () => { for (const frame of frames) worklet.audio(frame); });
}

test("Local Server records in memory, shows the spinner while transcribing, and inserts the text once", async () => {
	const f = await fixture({ language: "en-AU", service: "local", url: SITE });
	const reply = deferred<Response>();
	f.state.reply = reply.promise;
	await record(f, new Int16Array([1, 2, 3]), new Int16Array([4, 5]));
	assert.equal(Socket.all.length, 0);
	assert.equal(f.state.transcribes.length, 0, "nothing is sent while recording");
	await act(async () => { f.dictation.toggle(); });
	assert.equal(f.dictation.phase, "stopping", "the button shows the spinner");
	const [sent] = f.state.transcribes;
	assert.equal(sent!.url, "/api/stt/transcribe?language=en-AU");
	assert.equal(sent!.init.method, "POST");
	assert.deepEqual(sent!.init.headers, { "Content-Type": "audio/wav" });
	const wav = sent!.init.body as Uint8Array;
	assert.equal(wav.byteLength, 44 + 5 * 2);
	assert.deepEqual([...new Int16Array(wav.buffer, 44)], [1, 2, 3, 4, 5]);
	await act(async () => { reply.resolve(Response.json({ text: " Hello there. " })); });
	assert.deepEqual(f.state.appends, ["Hello there."]);
	assert.equal(f.dictation.phase, "idle");
	assert.equal(f.dictation.error, null);
	assert.equal(f.state.tokens, 0, "Local Server never mints a Deepgram token");
});

test("Esc while recording discards the audio without a request", async () => {
	const f = await fixture({ service: "local", url: SITE });
	await record(f, new Int16Array([1, 2, 3]));
	await act(async () => { f.dictation.cancel(); });
	assert.equal(f.dictation.phase, "idle");
	assert.equal(f.state.transcribes.length, 0);
	assert.deepEqual(f.state.appends, []);
});

test("Esc while transcribing aborts the request and inserts nothing", async () => {
	const f = await fixture({ service: "local", url: SITE });
	const reply = deferred<Response>();
	f.state.reply = reply.promise;
	await record(f, new Int16Array([1]));
	await act(async () => { f.dictation.toggle(); });
	const signal = f.state.transcribes[0]!.init.signal!;
	await act(async () => { f.dictation.cancel(); });
	assert.equal(signal.aborted, true);
	await act(async () => { reply.resolve(Response.json({ text: "late" })); });
	assert.deepEqual(f.state.appends, []);
	assert.equal(f.dictation.phase, "idle");
	assert.equal(f.dictation.error, null);
});

test("an empty transcript inserts nothing and shows no error", async () => {
	const f = await fixture({ service: "local", url: SITE });
	f.state.reply = Promise.resolve(Response.json({ text: "" }));
	await record(f, new Int16Array([0, 0]));
	await act(async () => { f.dictation.toggle(); });
	assert.deepEqual(f.state.appends, []);
	assert.equal(f.dictation.error, null);
	assert.equal(f.dictation.phase, "idle");
});

test("the route's message becomes the button's error", async () => {
	const f = await fixture({ service: "local", url: SITE });
	f.state.reply = Promise.resolve(Response.json({ message: DICTATION_NO_ADDRESS }, { status: 503 }));
	await record(f, new Int16Array([1]));
	await act(async () => { f.dictation.toggle(); });
	assert.equal(f.dictation.error, DICTATION_NO_ADDRESS);
	assert.deepEqual(f.state.appends, []);
	f.state.reply = Promise.resolve(Response.json({ message: "Dictation server returned an error (500)" }, { status: 502 }));
	await record(f, new Int16Array([1]));
	assert.equal(f.dictation.error, null, "the next start clears the error");
	await act(async () => { f.dictation.toggle(); });
	assert.equal(f.dictation.error, "Dictation server returned an error (500)");
});

test("a recording stops by itself at 10 minutes and is transcribed", async () => {
	const f = await fixture({ service: "local", url: SITE });
	await record(f, new Int16Array(LOCAL_DICTATION_MAX_SAMPLES - 1));
	assert.equal(f.dictation.phase, "recording");
	assert.equal(f.state.transcribes.length, 0);
	await act(async () => { Worklet.all.at(-1)!.audio(new Int16Array(1)); });
	assert.equal(f.state.transcribes.length, 1);
	const wav = f.state.transcribes[0]!.init.body as Uint8Array;
	assert.equal(wav.byteLength, 44 + LOCAL_DICTATION_MAX_SAMPLES * 2);
	assert.ok(wav.byteLength < 26 * 1024 * 1024, "under the proxy body buffer");
	assert.deepEqual(f.state.appends, ["Hello there."]);
	assert.equal(f.dictation.error, DICTATION_TIME_LIMIT);
	assert.equal(f.dictation.phase, "idle");
});

test("Local Server becomes the default when the environment sets an address", async () => {
	const f = await fixture({ language: "pl" }, { service: "local", url: "http://192.168.1.10:8000/v1", model: "whisper-1" });
	await record(f, new Int16Array([1]));
	await act(async () => { f.dictation.toggle(); });
	assert.equal(Socket.all.length, 0);
	assert.equal(f.state.transcribes[0]!.url, "/api/stt/transcribe?language=pl");
	assert.equal(f.state.tokens, 0);
});

test("a Deepgram selection keeps the socket path even when the environment defaults to Local Server", async () => {
	const f = await fixture({ language: "pl", service: "deepgram" }, { service: "local", url: "http://192.168.1.10:8000/v1", model: "whisper-1" });
	await act(async () => { f.dictation.toggle(); });
	const socket = Socket.all[0]!;
	assert.equal(new URL(socket.url).searchParams.get("language"), "pl");
	assert.deepEqual(socket.protocols, ["bearer", "test-token"]);
	await act(async () => { socket.open(); Worklet.all.at(-1)!.audio(new Int16Array([1, 2])); socket.final("Cześć"); });
	assert.equal(socket.sent.length, 1, "audio streams to the socket");
	await act(async () => { f.dictation.stop(); });
	assert.equal(socket.sent.at(-1), JSON.stringify({ type: "CloseStream" }));
	await act(async () => { socket.end(); });
	assert.deepEqual(f.state.appends, ["Cześć"]);
	assert.equal(f.state.transcribes.length, 0);
	assert.ok(f.state.tokens >= 1);
});

test("without an address from either source the run fails before the microphone opens", async () => {
	const f = await fixture({ service: "local" }, { service: "deepgram", url: "", model: "whisper-1" });
	await act(async () => { f.dictation.toggle(); });
	assert.equal(f.dictation.phase, "idle");
	assert.equal(f.dictation.error, DICTATION_NO_ADDRESS);
	assert.equal(Worklet.all.length, 0);
	assert.equal(f.state.transcribes.length, 0);
});

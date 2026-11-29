import React, { act } from "react";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { parseHTML } from "linkedom";
import {
	DictationBar, finishDictation, useDictation, useDictationTarget, WORKLET_FLUSH_TIMEOUT_MS, type Dictation,
} from "../components/dictation.tsx";
import { notifySettingsSaved } from "../components/settings-signal.ts";
import { useDictationLanguage } from "../components/dictation-preference.ts";
import { isDictationActive, useDictationActive } from "../components/dictation-state.ts";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { PluginStandardComposer } from "../components/plugin-composer.tsx";
import {
	DICTATION_NO_ADDRESS,
	DICTATION_TIME_LIMIT,
	DICTATION_UNREACHABLE,
	dictationEnvDefaults,
	LOCAL_DICTATION_MAX_SAMPLES,
	resolveDictation,
	type DictationDefaults,
	type UserSettings,
} from "../src/core/index.ts";

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
	return { promise, resolve, reject };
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

/** Behaves like public/worklets/pcm-capture.js: a flush posts the retained
 *  samples of the unfinished frame, then the acknowledgement. */
class Worklet {
	static all: Worklet[] = [];
	posted: unknown[] = [];
	/** The unfinished frame's samples. */
	retained: Int16Array | null = null;
	/** False: the worklet never acknowledges a flush. */
	acknowledges = true;
	port: { onmessage?: (event: { data: unknown }) => void; postMessage: (message: unknown) => void };
	constructor() {
		Worklet.all.push(this);
		this.port = {
			postMessage: (message) => {
				this.posted.push(message);
				if ((message as { type?: string }).type !== "flush" || !this.acknowledges) return;
				queueMicrotask(() => {
					if (this.retained) this.audio(this.retained);
					this.retained = null;
					this.port.onmessage?.({ data: { type: "flushed" } });
				});
			},
		};
	}
	connect() {}
	disconnect() {}
	audio(samples: Int16Array) { this.port.onmessage?.({ data: { type: "audio", buffer: samples } }); }
}

interface Sent { url: string; init: RequestInit }
type Mic = { getTracks: () => { stop: () => void }[] };

const SITE = "http://192.168.1.10:8000/v1";
/** Speech-level samples: well above the meter floor. */
const loud = (...samples: number[]) => Int16Array.from(samples);
/** The worklet's frame size. */
const FRAME = 2048;

const globals = globalThis as Record<string, unknown>;
let restore: (() => void) | undefined;
let dispose: (() => Promise<void>) | undefined;

async function fixture(dictation: UserSettings["dictation"], defaults?: DictationDefaults, options: {
	settingsRead?: Promise<void>;
	/** Renders a plugin's standard composer, with its own recorder, in place of the page's bar. */
	pluginComposer?: boolean;
} = {}) {
	const dom = parseHTML("<html><body><div id='root'></div></body></html>");
	const state = {
		record: { version: 1, dictation } as UserSettings,
		/** The order of the token mints and settings reads. */
		log: [] as string[],
		tokens: 0,
		captures: 0,
		stops: 0,
		reaches: 0,
		mic: undefined as Promise<Mic> | undefined,
		/** The reachability check's answer; 204 by default. */
		reach: undefined as (() => Promise<Response>) | undefined,
		transcribes: [] as Sent[],
		/** The transcribe route's answer; "Hello there." by default. */
		reply: undefined as (() => Promise<Response>) | undefined,
		appends: [] as string[],
		claimed: undefined as ((text: string) => void) | undefined,
		/** The plugin composer's sends and reported errors. */
		pluginSends: 0,
		pluginErrors: [] as unknown[],
	};
	Socket.all = [];
	Worklet.all = [];
	const env = defaults ?? dictationEnvDefaults({});
	const previous = new Map<string, PropertyDescriptor | undefined>();
	for (const [key, value] of Object.entries({
		React, window: dom.window, document: dom.document, CustomEvent: dom.window.CustomEvent,
		ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
		navigator: { userAgent: "", platform: "", mediaDevices: { getUserMedia: async () => {
			state.captures++;
			const mic = state.mic;
			state.mic = undefined;
			return mic ?? { getTracks: () => [{ stop() { state.stops++; } }] };
		} } },
		WebSocket: Socket, AudioContext: AudioGraph, AudioWorkletNode: Worklet,
		IS_REACT_ACT_ENVIRONMENT: true,
		fetch: async (url: string, init: RequestInit = {}) => {
			if (url === "/api/stt/token") {
				// The route: 204 when the server resolves Local Server.
				state.log.push("token");
				state.tokens++;
				return resolveDictation(state.record.dictation, env).service === "local"
					? new Response(null, { status: 204 })
					: Response.json({ token: "test-token" });
			}
			if (url === "/api/settings") {
				state.log.push("settings");
				await options.settingsRead;
				return Response.json({ settings: state.record, ...(defaults ? { dictationDefaults: defaults } : {}) });
			}
			if (url === "/api/settings/dictation") {
				state.record = { ...state.record, dictation: { ...state.record.dictation, ...JSON.parse(init.body as string) } };
				return Response.json({ settings: state.record });
			}
			if (!url.startsWith("/api/stt/transcribe")) return new Response(null, { status: 404 });
			if (url === "/api/stt/transcribe" && !init.method) {
				state.reaches++;
				return state.reach ? state.reach() : new Response(null, { status: 204 });
			}
			assert.match(url, /^\/api\/stt\/transcribe\?language=/);
			state.transcribes.push({ url, init });
			const reply = state.reply ? state.reply() : Promise.resolve(Response.json({ text: "Hello there." }));
			return new Promise<Response>((resolve, reject) => {
				init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
				reply.then(resolve, reject);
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
	let locked = false;
	function Harness() {
		const claimed = state.claimed;
		useDictationTarget(React.useCallback((text: string) => claimed?.(text), [claimed]), !!claimed);
		latest = useDictation({ append: (text) => state.appends.push(text) });
		setting = useDictationLanguage();
		// What the Language picker reads to lock itself.
		locked = useDictationActive();
		return options.pluginComposer
			? <InteractionLayersProvider><PluginStandardComposer
				composer={{ value: "Draft", onChange() {}, onSend() { state.pluginSends++; } }}
				model={{ value: undefined, onChange() {} }}
				thinking={{ model: undefined, value: undefined, onChange() {} }}
				dictation={{ onTranscript(text) { state.appends.push(text); } }}
				onError={(error) => { state.pluginErrors.push(error); }}
			/></InteractionLayersProvider>
			: <DictationBar dictation={latest} />;
	}
	const root = createRoot(document.getElementById("root")!);
	const render = async () => { await act(async () => { root.render(<Harness />); }); };
	if (options.settingsRead) {
		// Subscribe to the store and start a fresh read before the dictation hook mounts.
		function Reader() { setting = useDictationLanguage(); return null; }
		await act(async () => { root.render(<Reader />); });
		await act(async () => { notifySettingsSaved("dictation"); });
		state.log = [];
	}
	await render();
	// Each fixture is a new server record; drop the previous fixture's cache.
	if (!options.settingsRead && setting.language !== undefined) await act(async () => { notifySettingsSaved("dictation"); });
	dispose = async () => { await act(async () => { root.unmount(); }); };
	return {
		state,
		render,
		get dictation() { return latest; },
		get setting() { return setting; },
		get locked() { return locked; },
		button: () => document.querySelector<HTMLButtonElement>('[data-testid="dictation-toggle"]')!,
		unmount: async () => { await dispose!(); dispose = undefined; },
	};
}

afterEach(async () => { await dispose?.(); restore?.(); dispose = undefined; restore = undefined; });

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function record(f: Fixture, ...frames: Int16Array[]) {
	await act(async () => { f.dictation.toggle(); });
	assert.equal(f.dictation.phase, "recording");
	const worklet = Worklet.all.at(-1)!;
	await act(async () => { for (const frame of frames) worklet.audio(frame); });
}

const samplesOf = (sent: Sent) => {
	const wav = sent.init.body as Uint8Array;
	return [...new Int16Array(wav.buffer, wav.byteOffset + 44, (wav.byteLength - 44) / 2)];
};

test("Local Server records in memory, renders the spinner while transcribing, and inserts the text once", async () => {
	const f = await fixture({ language: "en-AU", service: "local", url: SITE });
	const reply = deferred<Response>();
	f.state.reply = () => reply.promise;
	await record(f, loud(1000, 2000, 3000), loud(4000, 5000));
	assert.equal(Socket.all.length, 0);
	assert.equal(f.state.transcribes.length, 0, "nothing is sent while recording");
	await act(async () => { f.dictation.toggle(); });
	assert.equal(f.dictation.phase, "stopping");
	assert.ok(f.button().querySelector('[class*="animate-spin"]'), "the Stop button renders the spinner");
	assert.equal(f.button().disabled, true);
	const [sent] = f.state.transcribes;
	assert.equal(sent!.url, "/api/stt/transcribe?language=en-AU");
	assert.equal(sent!.init.method, "POST");
	assert.deepEqual(sent!.init.headers, { "Content-Type": "audio/wav" });
	assert.deepEqual(samplesOf(sent!), [1000, 2000, 3000, 4000, 5000]);
	await act(async () => { reply.resolve(Response.json({ text: " Hello there. " })); });
	assert.deepEqual(f.state.appends, ["Hello there."]);
	assert.equal(f.dictation.phase, "idle");
	assert.equal(f.dictation.error, null);
	assert.equal(f.button().querySelector('[class*="animate-spin"]'), null);
	assert.equal(Socket.all.length, 0, "Local Server opens no Deepgram socket");
});

test("stop flushes the worklet's partial frame into the WAV, in order, before it is built", async () => {
	const f = await fixture({ service: "local", url: SITE });
	await record(f, loud(1000, 2000));
	const worklet = Worklet.all[0]!;
	worklet.retained = loud(3000, 4000, 5000);
	await act(async () => { f.dictation.toggle(); });
	assert.deepEqual(worklet.posted, [{ type: "flush" }]);
	assert.deepEqual(samplesOf(f.state.transcribes[0]!), [1000, 2000, 3000, 4000, 5000]);
});

test("without an acknowledgement the stop waits at most 250 ms for the flush", async () => {
	const f = await fixture({ service: "local", url: SITE });
	await record(f, loud(1000, 2000));
	Worklet.all[0]!.acknowledges = false;
	await act(async () => { f.dictation.toggle(); });
	assert.equal(f.state.transcribes.length, 0, "the stop waits for the acknowledgement");
	await act(async () => { await new Promise((done) => setTimeout(done, WORKLET_FLUSH_TIMEOUT_MS + 50)); });
	assert.deepEqual(samplesOf(f.state.transcribes[0]!), [1000, 2000]);
	assert.deepEqual(f.state.appends, ["Hello there."]);
});

test("Esc while recording discards the audio without a request", async () => {
	const f = await fixture({ service: "local", url: SITE });
	await record(f, loud(1000, 2000, 3000));
	await act(async () => { f.dictation.cancel(); });
	assert.equal(f.dictation.phase, "idle");
	assert.equal(f.state.transcribes.length, 0);
	assert.deepEqual(f.state.appends, []);
});

test("Esc while transcribing aborts the request, inserts nothing and stops a waiting submit", async () => {
	const f = await fixture({ service: "local", url: SITE });
	const reply = deferred<Response>();
	f.state.reply = () => reply.promise;
	await record(f, loud(1000));
	let finished!: Promise<void>;
	await act(async () => { finished = f.dictation.finish(); finished.catch(() => {}); });
	const signal = f.state.transcribes[0]!.init.signal!;
	await act(async () => { f.dictation.cancel(); });
	assert.equal(signal.aborted, true);
	await assert.rejects(finished, { name: "AbortError" });
	await act(async () => { reply.resolve(Response.json({ text: "late" })); });
	assert.deepEqual(f.state.appends, []);
	assert.equal(f.dictation.phase, "idle");
	assert.equal(f.dictation.error, null);
});

test("silent PCM is not uploaded, inserts nothing and shows no error; a quiet voice above the floor is sent", async () => {
	const f = await fixture({ service: "local", url: SITE });
	// RMS of 50/32768 is about -56 dB, under the -50 dB meter floor.
	await record(f, new Int16Array(FRAME), Int16Array.from({ length: FRAME }, (_, i) => (i % 2 ? 50 : -50)));
	let finished!: Promise<void>;
	await act(async () => { finished = f.dictation.finish(); });
	await finished;
	assert.equal(f.state.transcribes.length, 0);
	assert.deepEqual(f.state.appends, []);
	assert.equal(f.dictation.error, null);
	assert.equal(f.dictation.phase, "idle");
	// About -44 dB: above the floor.
	await record(f, new Int16Array(FRAME), Int16Array.from({ length: FRAME }, (_, i) => (i % 2 ? 200 : -200)));
	await act(async () => { f.dictation.toggle(); });
	assert.equal(f.state.transcribes.length, 1);
	assert.equal(samplesOf(f.state.transcribes[0]!).length, 2 * FRAME, "the silent frame is part of the recording");
});

test("a failed upload discards the recording: the recorder is idle, nothing is locked and the next press records again", async () => {
	const f = await fixture({ service: "local", url: SITE });
	f.state.reply = () => Promise.reject(new TypeError("Failed to fetch"));
	await record(f, loud(1000, 2000, 3000));
	await act(async () => { f.dictation.toggle(); });
	assert.equal(f.dictation.error, DICTATION_UNREACHABLE, "a network failure reaching the route");
	assert.equal(f.dictation.phase, "idle");
	assert.equal(f.button().getAttribute("aria-label"), `Dictation failed: ${DICTATION_UNREACHABLE}`);
	assert.equal(isDictationActive(), false, "the recorder holds no lock");
	assert.equal(f.locked, false, "the Language picker is not locked");

	f.state.reply = undefined;
	await act(async () => { f.button().click(); });
	assert.equal(f.state.captures, 2, "the next press opens the microphone again");
	assert.equal(f.state.transcribes.length, 1, "the next press sends nothing");
	assert.equal(f.dictation.phase, "recording");
	assert.equal(f.dictation.error, null);
	await act(async () => { Worklet.all.at(-1)!.audio(loud(4000)); });
	await act(async () => { f.dictation.toggle(); });
	assert.deepEqual(samplesOf(f.state.transcribes[1]!), [4000], "the failed recording is never sent again");
	assert.deepEqual(f.state.appends, ["Hello there."]);
});

test("after a failed upload, Esc leaves the error in place and sends nothing", async () => {
	const f = await fixture({ service: "local", url: SITE });
	f.state.reply = () => Promise.resolve(Response.json({ message: "Dictation server returned an error (500)" }, { status: 502 }));
	await record(f, loud(1000));
	await act(async () => { f.dictation.toggle(); });
	await act(async () => { window.dispatchEvent(new CustomEvent("lh:kbd-cancel-dictation")); });
	assert.equal(f.dictation.error, "Dictation server returned an error (500)");
	assert.equal(f.state.transcribes.length, 1);
	assert.equal(f.dictation.phase, "idle");
});

test("the route's failures map to the two dictation messages", async () => {
	const f = await fixture({ service: "local", url: SITE });
	const cases: [Response, string][] = [
		[Response.json({ message: "Dictation recording must be audio/wav" }, { status: 415 }), "Dictation server returned an error (415)"],
		[Response.json({ message: "Dictation recording is too large" }, { status: 413 }), "Dictation server returned an error (413)"],
		[Response.json({ message: "Unsupported dictation language" }, { status: 400 }), "Dictation server returned an error (400)"],
		[new Response("<html>", { status: 200 }), "Dictation server returned an error (200)"],
		[Response.json({ error: "Forbidden" }, { status: 403 }), "Dictation server returned an error (403)"],
		[Response.json({ message: DICTATION_UNREACHABLE }, { status: 502 }), DICTATION_UNREACHABLE],
	];
	for (const [response, message] of cases) {
		f.state.reply = () => Promise.resolve(response);
		await record(f, loud(1000));
		await act(async () => { f.dictation.toggle(); });
		assert.equal(f.dictation.error, message);
		assert.equal(f.dictation.phase, "idle");
	}
});

test("a failed transcription stops the waiting submit; a later submit with the recorder idle goes ahead", async () => {
	for (const [status, message] of [[502, "Dictation server returned an error (500)"], [503, DICTATION_NO_ADDRESS]] as const) {
		const f = await fixture({ service: "local", url: SITE });
		f.state.reply = () => Promise.resolve(Response.json({ message }, { status }));
		await record(f, loud(1000));
		let sent = false;
		let finished!: Promise<void>;
		await act(async () => { finished = finishDictation(); finished.then(() => { sent = true; }, () => {}); });
		await assert.rejects(finished, { name: "AbortError" });
		assert.equal(sent, false, `${status}: the submit waiting on finish() never runs`);
		assert.equal(f.dictation.error, message, `${status}: the error stays visible`);
		assert.deepEqual(f.state.appends, []);
		assert.equal(f.dictation.phase, "idle");
		assert.equal(isDictationActive(), false);
		// The next submit finds the recorder idle and goes ahead.
		await finishDictation();
		assert.equal(f.state.transcribes.length, 1, `${status}: nothing is sent again`);
		assert.equal(f.dictation.error, message);
		await f.unmount();
		restore?.();
		restore = undefined;
	}
});

test("two submits waiting on one upload settle together, as two waiting on one Deepgram stop do", async () => {
	const settled: string[] = [];
	const wait = () => {
		finishDictation().then(() => settled.push("first"), () => settled.push("first rejected"));
		finishDictation().then(() => settled.push("second"), () => settled.push("second rejected"));
	};
	const f = await fixture({ service: "local", url: SITE });
	const reply = deferred<Response>();
	f.state.reply = () => reply.promise;
	await record(f, loud(1000));
	await act(async () => { wait(); });
	assert.equal(f.state.transcribes.length, 1, "one upload");
	await act(async () => { reply.resolve(Response.json({ text: "Hello there." })); });
	assert.deepEqual(settled, ["first", "second"]);
	assert.deepEqual(f.state.appends, ["Hello there."], "the text lands once");

	f.state.reply = () => Promise.resolve(Response.json({ message: DICTATION_UNREACHABLE }, { status: 502 }));
	await record(f, loud(1000));
	settled.length = 0;
	await act(async () => { wait(); });
	assert.deepEqual(settled, ["first rejected", "second rejected"]);
	await f.unmount();
	restore?.();
	restore = undefined;

	const g = await fixture({ service: "deepgram" });
	await act(async () => { g.dictation.toggle(); });
	await act(async () => { Socket.all[0]!.open(); Socket.all[0]!.final("Hello there."); });
	settled.length = 0;
	await act(async () => { wait(); });
	await act(async () => { Socket.all[0]!.end(); });
	assert.deepEqual(settled, ["first", "second"]);
	assert.deepEqual(g.state.appends, ["Hello there."]);
});

test("a plugin composer's send stops quietly when its Local Server transcription fails", async () => {
	const f = await fixture({ service: "local", url: SITE }, undefined, { pluginComposer: true });
	f.state.reply = () => Promise.resolve(Response.json({ message: DICTATION_UNREACHABLE }, { status: 502 }));
	await act(async () => { f.button().click(); });
	await act(async () => { Worklet.all.at(-1)!.audio(loud(1000)); });
	// The Send button submits the composer's form.
	await act(async () => { document.querySelector('[data-testid="composer"]')!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })); });
	await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
	assert.equal(f.state.transcribes.length, 1);
	assert.equal(f.state.pluginSends, 0, "the send stops");
	assert.deepEqual(f.state.pluginErrors, [], "no plugin callback error is reported");
	assert.equal(f.button().getAttribute("aria-label"), `Dictation failed: ${DICTATION_UNREACHABLE}`, "the control shows the failure");
});

test("Deepgram still lets a pending submit go ahead after a lost connection, as on main", async () => {
	const f = await fixture({ service: "deepgram" });
	await act(async () => { f.dictation.toggle(); });
	await act(async () => { Socket.all[0]!.open(); });
	let finished!: Promise<void>;
	await act(async () => { finished = f.dictation.finish(); });
	await act(async () => { Socket.all[0]!.end(1006); });
	await act(async () => { Socket.all[1]!.end(1006); });
	await finished;
	assert.equal(f.dictation.error, "Deepgram connection lost (1006)");
});

test("the reachability check runs beside the microphone and the meter does not wait for it", async () => {
	const f = await fixture({ service: "local", url: SITE });
	const mic = deferred<Mic>();
	const reach = deferred<Response>();
	f.state.mic = mic.promise;
	f.state.reach = () => reach.promise;
	await act(async () => { f.dictation.toggle(); });
	assert.equal(f.state.reaches, 1);
	assert.equal(f.state.captures, 1, "the microphone opens while the check is pending");
	assert.ok(document.querySelector('[data-testid="dictation-meter"]'), "the optimistic meter shows");
	await act(async () => { mic.resolve({ getTracks: () => [{ stop() { f.state.stops++; } }] }); });
	assert.equal(f.dictation.phase, "recording", "the run records before the check answers");
	await act(async () => { reach.resolve(new Response(null, { status: 204 })); Worklet.all[0]!.audio(loud(1000)); });
	await act(async () => { f.dictation.toggle(); });
	assert.deepEqual(f.state.appends, ["Hello there."]);
});

test("an unreachable speech server ends the run at once and discards the audio", async () => {
	const f = await fixture({ service: "local", url: SITE });
	const reach = deferred<Response>();
	f.state.reach = () => reach.promise;
	await record(f, loud(1000, 2000));
	await act(async () => { reach.resolve(Response.json({ message: DICTATION_UNREACHABLE }, { status: 502 })); });
	assert.equal(f.dictation.phase, "idle");
	assert.equal(f.dictation.error, DICTATION_UNREACHABLE);
	assert.equal(f.state.stops, 1, "the microphone stops");
	assert.equal(f.state.transcribes.length, 0);
	assert.equal(isDictationActive(), false);
	f.state.reach = () => Promise.reject(new TypeError("Failed to fetch"));
	await act(async () => { f.dictation.toggle(); });
	assert.equal(f.state.captures, 2, "the next toggle starts a new recording");
	assert.equal(f.dictation.error, DICTATION_UNREACHABLE, "a failed check request also counts as unreachable");
	assert.equal(f.dictation.phase, "idle");
	assert.equal(f.state.transcribes.length, 0);
});

test("a stop before the check answers waits for it and sends nothing when the server is unreachable", async () => {
	const f = await fixture({ service: "local", url: SITE });
	const reach = deferred<Response>();
	f.state.reach = () => reach.promise;
	await record(f, loud(1000));
	let finished!: Promise<void>;
	await act(async () => { finished = f.dictation.finish(); finished.catch(() => {}); });
	assert.equal(f.state.transcribes.length, 0);
	await act(async () => { reach.resolve(Response.json({ message: DICTATION_UNREACHABLE }, { status: 502 })); });
	await assert.rejects(finished, { name: "AbortError" });
	assert.equal(f.state.transcribes.length, 0);
});

test("a submit before any audio exists goes ahead when the check fails during the stop", async () => {
	const f = await fixture({ service: "local", url: SITE });
	const reach = deferred<Response>();
	f.state.reach = () => reach.promise;
	await record(f);
	// The stop waits for the worklet's flush; the failed check lands meanwhile.
	Worklet.all[0]!.acknowledges = false;
	let finished!: Promise<void>;
	await act(async () => { finished = f.dictation.finish(); finished.catch(() => {}); });
	await act(async () => { reach.resolve(Response.json({ message: DICTATION_UNREACHABLE }, { status: 502 })); });
	await act(async () => { await new Promise((done) => setTimeout(done, WORKLET_FLUSH_TIMEOUT_MS + 50)); });
	await finished;
	assert.equal(f.dictation.phase, "idle");
	assert.equal(f.state.transcribes.length, 0, "nothing was recorded, so nothing is sent");
});

test("a recording stops at exactly 10 minutes of samples with a note, and is transcribed", async () => {
	const f = await fixture({ service: "local", url: SITE });
	const frame = Int16Array.from({ length: FRAME }, (_, i) => (i % 2 ? 4000 : -4000));
	const frames = Math.ceil(LOCAL_DICTATION_MAX_SAMPLES / FRAME);
	assert.notEqual(LOCAL_DICTATION_MAX_SAMPLES % FRAME, 0, "the last 2,048-sample frame crosses the cap");
	await record(f);
	const worklet = Worklet.all[0]!;
	worklet.retained = loud(1, 2, 3);
	await act(async () => {
		for (let i = 0; i < frames - 1; i++) worklet.audio(frame);
	});
	assert.equal(f.dictation.phase, "recording");
	await act(async () => { worklet.audio(frame); });
	assert.equal(f.state.transcribes.length, 1);
	const wav = f.state.transcribes[0]!.init.body as Uint8Array;
	assert.equal(wav.byteLength, 44 + LOCAL_DICTATION_MAX_SAMPLES * 2, "the crossing frame is cut and the flush adds nothing");
	assert.equal(new DataView(wav.buffer, wav.byteOffset).getUint32(40, true), LOCAL_DICTATION_MAX_SAMPLES * 2);
	assert.deepEqual(f.state.appends, ["Hello there."]);
	assert.equal(f.dictation.error, null, "the 10-minute stop is not a failure");
	assert.equal(f.dictation.notice, DICTATION_TIME_LIMIT);
	const name = f.button().getAttribute("aria-label")!;
	assert.equal(name, DICTATION_TIME_LIMIT);
	assert.equal(name.startsWith("Dictation failed:"), false);
	assert.equal(f.button().textContent, DICTATION_TIME_LIMIT);
});

test("Local Server becomes the default when the environment sets an address", async () => {
	const f = await fixture({ language: "pl" }, { service: "local", url: SITE, model: "whisper-1" });
	await record(f, loud(1000));
	await act(async () => { f.dictation.toggle(); });
	assert.equal(Socket.all.length, 0);
	assert.equal(f.state.transcribes[0]!.url, "/api/stt/transcribe?language=pl");
});

test("a Deepgram selection keeps the socket path, sends no flush, and checks no speech server", async () => {
	const f = await fixture({ language: "pl", service: "deepgram" }, { service: "local", url: SITE, model: "whisper-1" });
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
	assert.deepEqual(Worklet.all[0]!.posted, [], "Deepgram never asks the worklet to flush");
	assert.equal(f.state.transcribes.length, 0);
	assert.equal(f.state.reaches, 0);
});

test("without an address from either source the run fails before the microphone opens", async () => {
	const f = await fixture({ service: "local" }, { service: "deepgram", url: "", model: "whisper-1" });
	await act(async () => { f.dictation.toggle(); });
	assert.equal(f.dictation.phase, "idle");
	assert.equal(f.dictation.error, DICTATION_NO_ADDRESS);
	assert.equal(f.state.captures, 0, "no microphone request");
	assert.equal(Worklet.all.length, 0);
	assert.equal(f.state.reaches, 0);
	assert.equal(f.state.transcribes.length, 0);
});

test("the token pre-mint at mount runs beside the settings read, not after it", async () => {
	const read = deferred<void>();
	const f = await fixture({ service: "deepgram" }, undefined, { settingsRead: read.promise });
	assert.deepEqual(f.state.log, ["token"], "the mount mint did not wait for the pending settings read");
	await act(async () => { read.resolve(); });
});

test("a Local Server site gets 204 from the token route and reports no error; runs still pre-mint as on main", async () => {
	const f = await fixture({ service: "local", url: SITE });
	const tokens = f.state.tokens;
	assert.ok(tokens >= 1, "the mount pre-mint runs");
	assert.equal(f.dictation.error, null);
	await record(f, loud(1000));
	await act(async () => { f.dictation.toggle(); });
	assert.deepEqual(f.state.appends, ["Hello there."]);
	assert.equal(f.dictation.error, null);
	assert.equal(f.state.tokens, tokens + 1, "the run end pre-mints the next token");
});

test("switching the service to Deepgram in Settings pre-mints the next token then", async () => {
	const f = await fixture({ service: "local", url: SITE });
	const tokens = f.state.tokens;
	await act(async () => { assert.equal(await f.setting.saveSettings({ service: "deepgram" }), true); });
	assert.equal(f.state.tokens, tokens + 1);
	await act(async () => { f.dictation.toggle(); });
	assert.equal(f.state.tokens, tokens + 1, "the start uses the warm token");
	assert.deepEqual(Socket.all[0]!.protocols, ["bearer", "test-token"]);
});

test("a transcript goes to the question field the run started in after that field releases its claim, as with Deepgram", async () => {
	for (const service of ["local", "deepgram"] as const) {
		const f = await fixture(service === "local" ? { service, url: SITE } : { service });
		const first: string[] = [];
		f.state.claimed = (text) => first.push(text);
		await f.render();
		await act(async () => { f.dictation.toggle(); });
		if (service === "deepgram") await act(async () => { Socket.all[0]!.open(); Socket.all[0]!.final("Hello there."); });
		else await act(async () => { Worklet.all[0]!.audio(loud(1000)); });
		// The question field releases its claim before the transcript arrives.
		f.state.claimed = undefined;
		await f.render();
		await act(async () => { f.dictation.toggle(); });
		if (service === "deepgram") await act(async () => { Socket.all[0]!.end(); });
		assert.deepEqual(first, ["Hello there."], service);
		assert.deepEqual(f.state.appends, [], `${service}: the composer receives nothing`);
		await f.unmount();
		restore?.();
		restore = undefined;
	}
});

test("a stale tab that believes Deepgram re-reads the settings on a 204 and the next press records on Local Server", async () => {
	const f = await fixture({ service: "deepgram" });
	await act(async () => { f.dictation.toggle(); });
	await act(async () => { Socket.all[0]!.open(); Socket.all[0]!.final("First."); });
	// Another tab switches the site to Local Server; this tab still resolves Deepgram,
	// and the pre-mint after this run gets a 204.
	f.state.record = { version: 1, dictation: { service: "local", url: SITE } };
	await act(async () => { f.dictation.stop(); });
	await act(async () => { Socket.all[0]!.end(); });
	assert.deepEqual(f.state.appends, ["First."]);
	f.state.appends = [];
	await act(async () => { f.dictation.toggle(); });
	assert.equal(Socket.all.length, 1, "no socket without a token");
	assert.equal(f.dictation.phase, "idle");
	assert.equal(f.dictation.error, null, "the press ends with no error");
	assert.equal(isDictationActive(), false);
	await act(async () => { f.dictation.toggle(); });
	assert.equal(f.dictation.phase, "recording");
	assert.equal(f.state.reaches, 1, "the next press runs the Local Server check");
	await act(async () => { Worklet.all.at(-1)!.audio(loud(1000)); });
	await act(async () => { f.dictation.toggle(); });
	assert.deepEqual(f.state.appends, ["Hello there."]);
	assert.equal(f.dictation.error, null);
});

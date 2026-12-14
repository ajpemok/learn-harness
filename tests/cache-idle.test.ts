/**
 * The idle cache policy (server/cache-idle.ts). Shortly before the captured
 * request's cache entry expires, an idle session is warmed with a one-token
 * replay or compacted on the cached prefix, and nothing happens whenever the
 * entry cannot be shown to be there.
 *
 * Fake providers, an injected clock and injected timers: no network and no
 * real waiting.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
	createAssistantMessageEventStream,
	createFauxCore,
	createProvider,
	fauxAssistantMessage,
	fauxThinking,
	fauxText,
	normalizeContext,
	type Api,
	type AssistantMessage,
	type CacheRetention,
	type Model,
	type SimpleStreamOptions,
	type StreamFunction,
	type Usage,
} from "@earendil-works/pi-ai";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";

// Isolation before any store or runtime import.
const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lh-cache-idle-"));
const originalEnv = process.env, originalFetch = globalThis.fetch;
process.env = { PATH: originalEnv.PATH, HOME: directory, NODE_ENV: "test", NODE_TEST_CONTEXT: originalEnv.NODE_TEST_CONTEXT, LH_DATA_DIR: directory, LH_AUTH_FILE: path.join(directory, "auth.json"), ANTHROPIC_API_KEY: "fixture" };
fs.writeFileSync(process.env.LH_AUTH_FILE!, "{}");
globalThis.fetch = async () => { throw new Error("CLOSED: unexpected network request"); };
const { chatStore } = await import("../src/store/chats.ts");
const { writeSettings } = await import("../src/store/settings.ts");
const { awaitCompaction, compactionInFlight, ensureCompacted, kickCompaction, promptTokensOf } = await import("../src/server/compaction.ts");
import type { CompactionDeps, PrefixSummaryRequest } from "../src/server/compaction.ts";
const { captureRequests, clearLastRequest, lastRequestOf } = await import("../src/server/last-request.ts");
import type { ExpiryTimers, LastRequest } from "../src/server/last-request.ts";
const { ABORTED_REFRESH_WAIT_MS, awaitCacheRefresh, cacheIdleHeld, cacheIdlePending, cancelAllCacheIdle, cancelCacheIdle, HELD_RETRY_MS, holdCacheIdle, REFRESH_DEADLINE_MS, scheduleCacheIdle } = await import("../src/server/cache-idle.ts");
import type { CacheIdleHost, IdleClock } from "../src/server/cache-idle.ts";
const { eventsResponse } = await import("../src/server/events-stream.ts");
const { beginTurn, endTurn } = await import("../src/server/turn-liveness.ts");
const { deleteChatSession } = await import("../src/server/chats.ts");
const { handleChatInput } = await import("../src/server/chat-handler.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { piModels } = await import("../src/agent/models.ts");
import type { PiEngine } from "../src/agent/models.ts";
const { createTeacherAgent } = await import("../src/agent/teacher-agent.ts");
const { subscribe } = await import("../src/core/events.ts");
const { activeCompactionOf, newUserMessage, SUMMARY_HEADINGS, toLlmMessages } = await import("../src/core/index.ts");
import type { LhMessage } from "../src/core/index.ts";

after(() => {
	process.env = originalEnv;
	globalThis.fetch = originalFetch;
	fs.rmSync(directory, { recursive: true, force: true });
});

// ── fixtures ────────────────────────────────────────────────────────────────

const faux = createFauxCore({});
// The direct Anthropic route; adaptive thinking keeps a replay with reasoning
// on the cached prefix.
const MODEL = {
	...faux.getModel(),
	provider: "anthropic",
	api: "anthropic-messages",
	compat: { forceAdaptiveThinking: true },
	id: "chat-model",
	promptCache: { short: 300, long: 3_600 },
	cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
} as Model<Api>;
const MODEL_ID = `${MODEL.provider}:${MODEL.id}`;
const LAST_ASSISTANT_ID = "a-final reply";

const zeroUsage = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
const usage = (input: number, output: number, cacheRead = 0, cacheWrite = 0): Usage => ({ ...zeroUsage(), input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite });
const CACHED = () => usage(10, 20, 0, 500_000);
const big = (text: string) => newUserMessage(`${text}: ${"x".repeat(100 * 1024)}`);
const assistant = (text: string, extra: Partial<AssistantMessage> = {}): LhMessage => ({
	id: `a-${text}`, role: "assistant", content: [{ type: "text", text }], api: MODEL.api, provider: MODEL.provider, model: MODEL.id,
	usage: zeroUsage(), stopReason: "stop", timestamp: 2, ...extra,
}) as LhMessage;
const SUMMARY = SUMMARY_HEADINGS.map((heading, i) => `${heading}\nSection ${i + 1} content.`).join("\n\n");
const withUsage = (message: AssistantMessage, u: Usage): AssistantMessage => ({ ...message, usage: u });
const tick = () => new Promise((resolve) => setImmediate(resolve));

interface FakeTimer { check: () => Promise<void>; at: number; cleared: boolean; fired: boolean }

/** A clock whose timers run only when the test fires them. */
function fakeClock(start: number) {
	const timers: FakeTimer[] = [];
	const clock: IdleClock & { t: number } = {
		t: start,
		now: () => clock.t,
		setTimer: (check, delayMs) => {
			const timer: FakeTimer = { check, at: clock.t + delayMs, cleared: false, fired: false };
			timers.push(timer);
			return timer;
		},
		clearTimer: (timer) => { (timer as FakeTimer).cleared = true; },
	};
	const live = () => timers.filter((timer) => !timer.cleared && !timer.fired);
	/** Move the clock to the live timer due `delayMs` from now and run it. */
	const runAfter = async (delayMs: number) => {
		const timer = live().find((candidate) => candidate.at === clock.t + delayMs);
		assert.ok(timer, `a timer is due ${delayMs} ms from now`);
		timer.fired = true;
		clock.t = timer.at;
		await timer.check();
	};
	/** Move the clock to the one live timer and run its check. */
	const fire = async () => {
		const [timer, ...others] = live();
		assert.ok(timer, "a timer is set");
		assert.equal(others.length, 0, "one timer per chat");
		timer.fired = true;
		clock.t = timer.at;
		await timer.check();
	};
	return { clock, timers, live, fire, runAfter };
}

/** A saved chat whose last request went through the real capture. The
 * captured request is the projection before the last assistant message, and
 * its reply is that message. */
async function session(label: string, options: { retention?: CacheRetention; level?: ThinkingLevel | undefined; model?: Model<Api>; now?: () => number; timers?: ExpiryTimers } = {}) {
	const chat = chatStore.createChat(label);
	const messages = [big("u1"), assistant("a1"), big("u2"), assistant("final reply", { usage: CACHED() })];
	chatStore.saveMessages(chat.id, messages);
	const projection = toLlmMessages(messages);
	const context = normalizeContext({ systemPrompt: "SYSTEM PROMPT", messages: projection.slice(0, -1) });
	const stream = createAssistantMessageEventStream();
	const level = "level" in options ? options.level : "high";
	captureRequests(chat.id, () => stream, () => ({ retention: options.retention, level }), options.now, options.timers)(options.model ?? MODEL, context, { sessionId: chat.id, maxTokens: 1_234 });
	stream.end(projection.at(-1) as AssistantMessage);
	await stream.result();
	await tick();
	const entry = lastRequestOf(chat.id, options.now?.())!;
	assert.ok(entry, "the capture published");
	return { chatId: chat.id, entry };
}

type Settings = ReturnType<CacheIdleHost["settings"]>;
const settingsWith = (cacheWarming: Partial<Settings["cacheWarming"]> = {}, compaction: Partial<Settings["compaction"]> = {}): Settings => ({
	cacheWarming: { enabled: true, windowMinutes: 30, ...cacheWarming },
	compaction: { thresholdTokens: 150_000, includeReasoning: false, prefixSummary: false, idleCompaction: false, idleThresholdTokens: 40_000, ...compaction },
});

interface Refresh { model: Model<Api>; context: LastRequest["context"]; options: SimpleStreamOptions }

/** A host with a fake engine. The refresh reply comes from `reply`, or the
 * refresh waits until its signal aborts when `reply` returns null. */
function hostFor(chatId: string, clock: IdleClock & { t: number }, overrides: {
	settings?: Settings;
	engine?: Partial<PiEngine>;
	host?: Partial<CacheIdleHost>;
	reply?: () => AssistantMessage | null;
	abortedReply?: () => AssistantMessage;
	compaction?: Partial<CompactionDeps>;
	prefixReply?: () => AssistantMessage;
} = {}) {
	const refreshes: Refresh[] = [];
	const calls = { compactionDeps: 0, prefix: [] as PrefixSummaryRequest[], text: 0 };
	const streamFn: StreamFunction = (model, context, options) => {
		refreshes.push({ model, context, options: options as SimpleStreamOptions });
		const stream = createAssistantMessageEventStream();
		const reply = overrides.reply ? overrides.reply() : withUsage(fauxAssistantMessage(""), usage(3, 1, 500_000));
		if (reply) stream.end(reply);
		else options!.signal!.addEventListener("abort", () => stream.end(overrides.abortedReply?.() ?? withUsage(fauxAssistantMessage("", { stopReason: "aborted" }), zeroUsage())));
		return stream;
	};
	const engine: PiEngine = { model: MODEL, level: "high", streamFn, ...overrides.engine };
	const host: CacheIdleHost = {
		chatStore,
		conversationSpec: () => ({ provider: "anthropic", id: MODEL.id }),
		backgroundAllowed: () => true,
		engineFor: () => engine,
		cacheRetention: () => undefined,
		settings: () => overrides.settings ?? settingsWith(),
		compactionDeps: () => {
			calls.compactionDeps++;
			return {
				chatStore,
				engine: { model: MODEL, level: "high" } as PiEngine,
				textSummaryEngine: { model: MODEL } as PiEngine,
				cacheRetention: () => undefined,
				lastRequest: () => lastRequestOf(chatId, clock.t),
				now: () => clock.t,
				modelId: MODEL_ID,
				kind: "teach",
				thresholdTokens: 150_000,
				systemPromptTokens: 100,
				summarize: async () => {
					calls.text++;
					return { summary: "TEXT SUMMARY", usage: usage(1_000, 100) };
				},
				summarizePrefix: async (request) => {
					calls.prefix.push(request);
					return overrides.prefixReply?.() ?? withUsage(fauxAssistantMessage([fauxText(SUMMARY)]), usage(10, 200, 50_000));
				},
				...overrides.compaction,
			};
		},
		clock,
		...overrides.host,
	};
	return { host, refreshes, calls };
}

/** One idle chat scheduled on a fake clock at its capture's send time. */
async function scheduled(label: string, overrides: Parameters<typeof hostFor>[2] = {}, captureOptions: Parameters<typeof session>[1] = {}) {
	const s = await session(label, captureOptions);
	const time = fakeClock(s.entry.sentAt);
	const h = hostFor(s.chatId, time.clock, overrides);
	scheduleCacheIdle(s.chatId, h.host);
	return { ...s, ...time, ...h };
}

/** A refresh stream the test ends by hand with `end`. An abort ends it with
 * an aborted reply. */
function handRefresh() {
	const sent: SimpleStreamOptions[] = [];
	let end: (reply: AssistantMessage) => void = () => { throw new Error("no refresh in flight"); };
	const streamFn: StreamFunction = (_model, _context, options) => {
		sent.push(options as SimpleStreamOptions);
		const stream = createAssistantMessageEventStream();
		end = (reply) => stream.end(reply);
		options!.signal!.addEventListener("abort", () => stream.end(withUsage(fauxAssistantMessage("", { stopReason: "aborted" }), zeroUsage())));
		return stream;
	};
	return { streamFn, sent, end: (reply: AssistantMessage) => end(reply) };
}

/** A refresh stream that ignores its abort signal. The test ends it by hand
 * with `end`. */
function stuckRefresh() {
	const sent: SimpleStreamOptions[] = [];
	let end: (reply: AssistantMessage) => void = () => { throw new Error("no refresh in flight"); };
	const streamFn: StreamFunction = (_model, _context, options) => {
		sent.push(options as SimpleStreamOptions);
		const stream = createAssistantMessageEventStream();
		end = (reply) => stream.end(reply);
		return stream;
	};
	return { streamFn, sent, end: (reply: AssistantMessage) => end(reply) };
}

/** Capture expiry timers the test runs by hand with `runLive`. */
function handExpiry() {
	const set: Array<{ run: () => void; cleared: boolean; ran: boolean }> = [];
	const timers: ExpiryTimers = {
		setTimer: (run) => { const timer = { run, cleared: false, ran: false }; set.push(timer); return timer; },
		clearTimer: (timer) => { (timer as { cleared: boolean }).cleared = true; },
	};
	const live = () => set.filter((timer) => !timer.cleared && !timer.ran);
	const runLive = () => { for (const timer of live()) { timer.ran = true; timer.run(); } };
	return { timers, set, live, runLive };
}

/** A promise and the function that resolves it. */
function gate() {
	let open: () => void = () => {};
	const promise = new Promise<void>((resolve) => { open = resolve; });
	return { promise, open };
}

/** What a fixture provider's credential lookup awaits first, when set, and
 * the number of lookups when the fixture counts them. */
interface CredentialHook { lookup?: () => Promise<void> | void; lookups?: number }

/** Run `body` with a fixture Anthropic provider whose credential lookup
 * first awaits `hook.lookup` when one is set. Captures made inside `body`
 * carry that provider's credential. */
async function withCredentialHook(body: (hook: CredentialHook) => Promise<void>) {
	const builtin = piModels().getProvider("anthropic")!;
	const hook: CredentialHook = {};
	piModels().setProvider(createProvider({ id: "anthropic", models: [MODEL], auth: { apiKey: { name: "fixture", resolve: async () => { await hook.lookup?.(); return { auth: { apiKey: "fixture" } }; } } }, api: { stream: faux.streamSimple, streamSimple: faux.streamSimple } }));
	try {
		await body(hook);
	} finally {
		piModels().setProvider(builtin);
	}
}

/** The process's shutdown state (shutdown.ts). Tests set `draining` and
 * restore it. */
const shutdownState = () => (globalThis as unknown as Record<symbol, { draining: boolean }>)[Symbol.for("lh.serverShutdown")]!;

const refreshEntries = (chatId: string) => (chatStore.getChat(chatId)?.turns ?? []).filter((turn) => turn.kind === "cache-refresh");
const markerOf = (chatId: string) => activeCompactionOf(chatStore.getChat(chatId)!.messages);

// One open window for every test that needs it; condition 3 closes it.
let window: ReadableStreamDefaultReader<Uint8Array> | undefined;
const openWindow = () => { window = eventsResponse().body!.getReader(); };
const closeWindow = async () => { await window?.cancel(); window = undefined; };
before(openWindow);
after(closeWindow);

// ── scheduling ──────────────────────────────────────────────────────────────

describe("scheduling", () => {
	it("sets one timer at Pi's refresh moment for five-minute and one-hour lifetimes", async () => {
		const short = await scheduled("schedule short");
		assert.equal(short.live().length, 1);
		assert.equal(short.live()[0]!.at, short.entry.sentAt + 270_000, "90% of five minutes");
		assert.ok(cacheIdlePending(short.chatId));
		const long = await scheduled("schedule long", {}, { retention: "long" });
		assert.equal(long.entry.expiresAt - long.entry.sentAt, 3_600_000);
		assert.equal(long.live()[0]!.at, long.entry.sentAt + 3_240_000, "90% of one hour");
		cancelCacheIdle(short.chatId);
		cancelCacheIdle(long.chatId);
	});

	it("sets no timer when the moment has passed or no entry exists, and clears earlier state", async () => {
		const s = await session("schedule passed");
		const time = fakeClock(s.entry.sentAt + 280_000);
		scheduleCacheIdle(s.chatId, hostFor(s.chatId, time.clock).host);
		assert.equal(time.timers.length, 0);
		assert.equal(cacheIdlePending(s.chatId), false);

		const t = await scheduled("schedule then no entry");
		assert.equal(t.live().length, 1);
		clearLastRequest(t.chatId);
		scheduleCacheIdle(t.chatId, t.host);
		assert.equal(t.live().length, 0, "the earlier timer is cleared");
		assert.equal(cacheIdlePending(t.chatId), false);
		const none = chatStore.createChat("schedule nothing");
		scheduleCacheIdle(none.id, t.host);
		assert.equal(cacheIdlePending(none.id), false);
	});

	it("schedules nothing while a turn runs for the chat or after shutdown has begun", async () => {
		const s = await session("schedule refused");
		const time = fakeClock(s.entry.sentAt);
		const h = hostFor(s.chatId, time.clock);
		assert.ok(beginTurn(s.chatId));
		try {
			scheduleCacheIdle(s.chatId, h.host);
		} finally {
			endTurn(s.chatId);
		}
		assert.equal(time.timers.length, 0, "a running turn");
		assert.equal(cacheIdlePending(s.chatId), false);
		const shutdown = shutdownState();
		shutdown.draining = true;
		try {
			scheduleCacheIdle(s.chatId, h.host);
		} finally {
			shutdown.draining = false;
		}
		assert.equal(time.timers.length, 0, "the server drains");
		assert.equal(cacheIdlePending(s.chatId), false);
		scheduleCacheIdle(s.chatId, h.host);
		assert.equal(time.live().length, 1, "otherwise one timer");
		await cancelCacheIdle(s.chatId);
	});
});

// ── stop conditions ─────────────────────────────────────────────────────────

describe("stop conditions", () => {
	/** Fire the chat's timer and check that nothing was sent or scheduled. */
	async function assertStops(s: Awaited<ReturnType<typeof scheduled>>, label: string) {
		await s.fire();
		assert.equal(s.refreshes.length, 0, `${label}: no refresh`);
		assert.equal(s.calls.compactionDeps, 0, `${label}: no compaction`);
		assert.equal(s.live().length, 0, `${label}: no timer`);
		assert.equal(cacheIdlePending(s.chatId), false, `${label}: state cleared`);
	}
	const bothOn = settingsWith({}, { idleCompaction: true });

	it("1. no captured request", async () => {
		const s = await scheduled("stop 1", { settings: bothOn });
		clearLastRequest(s.chatId);
		await assertStops(s, "cleared capture");
	});

	it("2. a running turn or a compaction in flight", async () => {
		const turn = await scheduled("stop 2 turn", { settings: bothOn });
		assert.ok(beginTurn(turn.chatId));
		try {
			await assertStops(turn, "turn");
		} finally {
			endTurn(turn.chatId);
		}
		const busy = await scheduled("stop 2 compaction", { settings: bothOn });
		let finish: (value: { summary: string; usage: Usage }) => void = () => {};
		const deps = hostFor(busy.chatId, busy.clock).host.compactionDeps(busy.chatId)!;
		kickCompaction(() => ({ ...deps, thresholdTokens: 40_000, lastRequest: () => undefined, summarize: () => new Promise((resolve) => { finish = resolve; }) }), busy.chatId);
		assert.ok(compactionInFlight(busy.chatId));
		await assertStops(busy, "compaction");
		finish({ summary: "TEXT SUMMARY", usage: usage(1, 1) });
		await awaitCompaction(busy.chatId);
	});

	it("3. no connected window", async () => {
		const s = await scheduled("stop 3", { settings: bothOn });
		await closeWindow();
		try {
			await assertStops(s, "no window");
		} finally {
			openWindow();
		}
	});

	it("2. warming and idle compaction off: the check stops before the credential lookup, the chat read and the engine build", async (t) => {
		for (const prefixSummary of [false, true]) {
			const work: string[] = [];
			const s = await scheduled(`stop switches off, prefix summary ${prefixSummary}`, {
				settings: settingsWith({ enabled: false }, { idleCompaction: false, prefixSummary }),
				host: {
					conversationSpec: () => { work.push("conversation resolved"); return { provider: "anthropic", id: MODEL.id }; },
					engineFor: () => { work.push("engine built"); throw new Error("not built"); },
				},
			});
			const getAuth = t.mock.method(piModels(), "getAuth");
			const getChat = t.mock.method(chatStore, "getChat");
			try {
				await assertStops(s, `prefix summary ${prefixSummary}`);
			} finally {
				getAuth.mock.restore();
				getChat.mock.restore();
			}
			assert.equal(getAuth.mock.callCount(), 0, "no credential lookup");
			assert.equal(getChat.mock.callCount(), 0, "no chat read");
			assert.deepEqual(work, []);
			if (prefixSummary) {
				assert.ok(lastRequestOf(s.chatId, s.clock.t), "the cached-prefix summary may still read the capture");
				clearLastRequest(s.chatId);
			} else assert.equal(lastRequestOf(s.chatId, s.clock.t), undefined, "nothing reads the capture, so it is cleared");
		}
	});

	it("2. the three switches off beside a running turn or a compaction in flight: the capture stays for them", async () => {
		const off = settingsWith({ enabled: false }, { idleCompaction: false, prefixSummary: false });
		const turn = await scheduled("stop switches off turn", { settings: off });
		assert.ok(beginTurn(turn.chatId));
		try {
			await assertStops(turn, "turn");
		} finally {
			endTurn(turn.chatId);
		}
		assert.ok(lastRequestOf(turn.chatId, turn.clock.t), "the running turn's capture is left alone");
		clearLastRequest(turn.chatId);

		const busy = await scheduled("stop switches off compaction", { settings: off });
		let finish: (value: { summary: string; usage: Usage }) => void = () => {};
		const deps = hostFor(busy.chatId, busy.clock).host.compactionDeps(busy.chatId)!;
		kickCompaction(() => ({ ...deps, thresholdTokens: 40_000, lastRequest: () => undefined, summarize: () => new Promise((resolve) => { finish = resolve; }) }), busy.chatId);
		assert.ok(compactionInFlight(busy.chatId));
		await assertStops(busy, "compaction");
		assert.ok(lastRequestOf(busy.chatId, busy.clock.t), "a compaction in flight may still read the capture");
		finish({ summary: "TEXT SUMMARY", usage: usage(1, 1) });
		await awaitCompaction(busy.chatId);
		clearLastRequest(busy.chatId);
	});

	it("2. the switches turned off during the credential lookup: the check stops before the chat read and the engine build", async (t) => {
		await withCredentialHook(async (hook) => {
			const work: string[] = [];
			let current = settingsWith();
			const s = await scheduled("stop switches off mid lookup", {
				host: {
					settings: () => current,
					conversationSpec: () => { work.push("conversation resolved"); return { provider: "anthropic", id: MODEL.id }; },
					engineFor: () => { work.push("engine built"); throw new Error("not built"); },
				},
			});
			const lookup = gate();
			hook.lookup = () => lookup.promise;
			const getChat = t.mock.method(chatStore, "getChat");
			try {
				const firing = s.fire();
				await tick();
				current = settingsWith({ enabled: false }, { idleCompaction: false, prefixSummary: false });
				lookup.open();
				await firing;
			} finally {
				hook.lookup = undefined;
				getChat.mock.restore();
			}
			assert.equal(getChat.mock.callCount(), 0, "no chat read");
			assert.deepEqual(work, []);
			assert.equal(s.refreshes.length, 0);
			assert.equal(lastRequestOf(s.chatId, s.clock.t), undefined, "nothing reads the capture, so it is cleared");
			assert.equal(cacheIdlePending(s.chatId), false);
		});
	});

	it("4. the conversation no longer resolves, changed model, or may not run in the background", async () => {
		const cases: Array<[string, Parameters<typeof hostFor>[2]]> = [
			["no spec", { host: { conversationSpec: () => null } }],
			["engine unavailable", { host: { engineFor: () => { throw new Error("catalog has no model"); } } }],
			["another model", { engine: { model: { ...MODEL, id: "other-model" } } }],
			["background off", { host: { backgroundAllowed: () => false } }],
		];
		for (const [label, overrides] of cases) {
			const s = await scheduled(`stop 4 ${label}`, { settings: bothOn, ...overrides });
			await assertStops(s, label);
		}
	});
});

// ── warming ─────────────────────────────────────────────────────────────────

describe("warming", () => {
	it("a successful refresh replays the capture with Pi's one-token options, records it and reschedules from its send time", async () => {
		const s = await scheduled("warm success");
		const events: string[] = [];
		const off = subscribe((event) => { if (event.type === "record-changed" && event.chatId === s.chatId) events.push(event.type); });
		const firedAt = s.live()[0]!.at;
		const before = Date.now();
		await s.fire();
		off();
		assert.equal(s.refreshes.length, 1);
		const [sent] = s.refreshes;
		assert.equal(sent!.model, s.entry.model);
		assert.equal(sent!.context, s.entry.context, "the captured context, unchanged");
		const { signal, ...options } = sent!.options;
		assert.ok(signal instanceof AbortSignal);
		assert.deepEqual(options, { sessionId: s.chatId, maxTokens: 1, disableContinuation: true, maxRetries: 0 });

		const [entry, ...others] = refreshEntries(s.chatId);
		assert.equal(others.length, 0);
		assert.equal(entry!.kind, "cache-refresh");
		assert.equal(entry!.messageId, LAST_ASSISTANT_ID);
		assert.equal(entry!.model, MODEL_ID);
		const at = Date.parse(entry!.at);
		assert.ok(at >= before && at <= Date.now(), "the record's time is wall clock time");
		assert.deepEqual(entry!.steps, [{ inputTokens: 3, outputTokens: 1, cacheReadTokens: 500_000, cacheWriteTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 0 }]);
		assert.deepEqual(events, ["record-changed"]);

		const refreshed = lastRequestOf(s.chatId, firedAt)!;
		assert.equal(refreshed.sentAt, firedAt);
		assert.ok(refreshed.dispatchedAt >= before && refreshed.dispatchedAt <= Date.now(), "the wall clock send time moves to the refresh");
		assert.equal(refreshed.expiresAt, firedAt + 300_000);
		assert.equal(s.live()[0]!.at, firedAt + 270_000);
		cancelCacheIdle(s.chatId);
	});

	for (const [label, reply, extended] of [
		["a hit", () => withUsage(fauxAssistantMessage(""), usage(3, 1, 500_000)), true],
		["a miss", () => withUsage(fauxAssistantMessage(""), usage(10, 1, 0, 500_000)), false],
	] as const) {
		it(`a refresh still in flight at the capture's old expiry (${label}): the expiry timer leaves the capture to the refresh`, async (t) => {
			const warn = t.mock.method(console, "warn", () => {});
			const hand = handRefresh();
			const time = fakeClock(1_000_000_000);
			const expiry = handExpiry();
			const s = await session(`warm late ${label}`, { now: () => time.clock.t, timers: expiry.timers });
			const h = hostFor(s.chatId, time.clock, { engine: { streamFn: hand.streamFn } });
			scheduleCacheIdle(s.chatId, h.host);
			const firing = time.fire();
			await tick();
			assert.equal(hand.sent.length, 1, "the refresh is in flight, sent 270 s after the request");
			const refreshSentAt = time.clock.t;
			// The old expiry passes before the provider replies.
			time.clock.t = s.entry.expiresAt + 5_000;
			expiry.runLive();
			assert.equal(lastRequestOf(s.chatId, time.clock.t), undefined, "an expired capture is not readable");
			hand.end(reply());
			await firing;
			const refreshed = lastRequestOf(s.chatId, time.clock.t);
			if (extended) {
				assert.equal(refreshed?.expiresAt, refreshSentAt + 300_000, "the hit extends the capture from the refresh's send time");
				assert.equal(expiry.live().length, 1, "and its expiry timer is set again");
				assert.ok(time.live().some((timer) => timer.at === refreshSentAt + 270_000), "the next check is scheduled from the refresh");
				assert.equal(warn.mock.callCount(), 0);
			} else {
				assert.equal(refreshed, undefined, "the miss clears the capture");
				assert.equal(expiry.live().length, 0);
				assert.equal(cacheIdlePending(s.chatId), false);
				assert.equal(warn.mock.callCount(), 1);
			}
			await cancelCacheIdle(s.chatId);
			clearLastRequest(s.chatId);
		});
	}

	it("a draining server sets no expiry timer for a new capture", async () => {
		const expiry = handExpiry();
		const state = shutdownState();
		const draining = state.draining;
		state.draining = true;
		try {
			const s = await session("capture while draining", { timers: expiry.timers });
			assert.equal(expiry.set.length, 0);
			clearLastRequest(s.chatId);
		} finally {
			state.draining = draining;
		}
	});

	it("warming ends with the window", async () => {
		const s = await scheduled("warm window", { settings: settingsWith({ windowMinutes: 5 }) });
		await s.fire();
		assert.equal(s.refreshes.length, 1, "270 s after the turn: inside five minutes");
		await s.fire();
		assert.equal(s.refreshes.length, 1, "540 s after the turn: the window has ended");
		assert.equal(s.live().length, 0);
		assert.equal(cacheIdlePending(s.chatId), false);
	});

	it("the window runs from the last real request: a settle with no new capture after a refresh does not restart it", async () => {
		const s = await scheduled("warm window anchor", { settings: settingsWith({ windowMinutes: 5 }) });
		await s.fire();
		assert.equal(s.refreshes.length, 1, "270 s after the request");
		const refreshed = lastRequestOf(s.chatId, s.clock.t)!;
		assert.equal(refreshed.requestSentAt, s.entry.requestSentAt, "the refresh keeps the request's send time");
		assert.equal(refreshed.sentAt, s.clock.t, "and extends the expiry from its own");
		// A turn settles without sending a request: the settle schedules again
		// from the same capture.
		scheduleCacheIdle(s.chatId, s.host);
		await s.fire();
		assert.equal(s.refreshes.length, 1, "540 s after the request: past the five-minute window");
		assert.equal(cacheIdlePending(s.chatId), false);
	});

	it("each failing precondition leads to idle compaction when it is on, and to nothing when it is off", async () => {
		const budgetModel = { ...MODEL, compat: undefined } as Model<Api>;
		const cases: Array<[string, { settings?: Partial<Settings["cacheWarming"]>; overrides?: Parameters<typeof hostFor>[2]; capture?: Parameters<typeof session>[1] }]> = [
			["warming off", { settings: { enabled: false } }],
			["the window has passed", { settings: { windowMinutes: 4 } }],
			["another retention now", { overrides: { host: { cacheRetention: () => "long" } } }],
			["another thinking level now", { overrides: { engine: { level: "low" } } }],
			["a replay Pi cannot keep cached", { overrides: { engine: { model: budgetModel } }, capture: { model: budgetModel } }],
			["no prices", { overrides: { engine: { model: { ...MODEL, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } } }, capture: { model: { ...MODEL, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } } }],
		];
		for (const [label, { settings, overrides, capture }] of cases) {
			for (const idleCompaction of [false, true]) {
				const s = await scheduled(`warm precondition ${label} ${idleCompaction}`, { ...overrides, settings: settingsWith(settings, { idleCompaction }) }, capture);
				await s.fire();
				await awaitCompaction(s.chatId);
				assert.equal(s.refreshes.length, 0, `${label}: no refresh`);
				assert.equal(s.calls.compactionDeps, idleCompaction ? 1 : 0, `${label}: compaction ${idleCompaction ? "attempted" : "not attempted"}`);
				assert.equal(s.live().length, 0, `${label}: nothing scheduled`);
				assert.equal(cacheIdlePending(s.chatId), false);
			}
		}
	});

	const rejecting: StreamFunction = () => ({ result: () => Promise.reject(new Error("offline fixture")) }) as never;
	for (const [label, overrides, recorded] of [
		["no cache read", { reply: () => withUsage(fauxAssistantMessage(""), usage(10, 1, 0, 500_000)) }, 1],
		["an error reply", { reply: () => withUsage(fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded" }), usage(10, 0, 500_000)) }, 1],
		["a stream that rejects", { engine: { streamFn: rejecting } }, 0],
	] as const) {
		it(`a miss (${label}) warns, clears the capture, records reported usage and stops`, async (t) => {
			const warn = t.mock.method(console, "warn", () => {});
			const s = await scheduled(`warm miss ${label}`, { ...overrides, settings: settingsWith({}, { idleCompaction: true }) });
			await s.fire();
			assert.equal(s.refreshes.length, "reply" in overrides ? 1 : 0, "the fake engine records only the replies it builds");
			assert.equal(warn.mock.callCount(), 1);
			assert.match(String(warn.mock.calls[0]!.arguments[0]), new RegExp(s.chatId));
			assert.equal(lastRequestOf(s.chatId, s.clock.t), undefined);
			assert.equal(refreshEntries(s.chatId).length, recorded, "usage is recorded when the provider reported tokens");
			assert.equal(s.calls.compactionDeps, 0, "no idle compaction follows a miss");
			assert.equal(s.live().length, 0);
			assert.equal(cacheIdlePending(s.chatId), false);
		});
	}

	it("a refresh that reads less than 90% of the captured prompt is a miss: it warns with both numbers, clears the capture and stops", async (t) => {
		const warn = t.mock.method(console, "warn", () => {});
		// The captured reply's prompt is 10 fresh + 500,000 written = 500,010 tokens.
		const s = await scheduled("warm partial miss", { reply: () => withUsage(fauxAssistantMessage(""), usage(50_010, 1, 450_000)), settings: settingsWith({}, { idleCompaction: true }) });
		await s.fire();
		assert.equal(s.refreshes.length, 1);
		assert.equal(warn.mock.callCount(), 1);
		const text = String(warn.mock.calls[0]!.arguments[0]);
		assert.ok(text.includes(s.chatId), text);
		assert.ok(text.includes("read 450000 cached tokens of the 500010-token captured prompt"), text);
		assert.equal(lastRequestOf(s.chatId, s.clock.t), undefined);
		assert.equal(refreshEntries(s.chatId).length, 1, "the billed refresh is recorded");
		assert.equal(s.calls.compactionDeps, 0, "no idle compaction follows a miss");
		assert.equal(s.live().length, 0);
		assert.equal(cacheIdlePending(s.chatId), false);

		warn.mock.resetCalls();
		const hit = await scheduled("warm 90% read", { reply: () => withUsage(fauxAssistantMessage(""), usage(50_001, 1, 450_009)) });
		await hit.fire();
		assert.equal(warn.mock.callCount(), 0);
		assert.ok(lastRequestOf(hit.chatId, hit.clock.t), "90% of the captured prompt is a hit");
		assert.equal(hit.live().length, 1, "rescheduled");
		cancelCacheIdle(hit.chatId);
	});

	it("a refresh another model served is a miss: its usage is recorded under that model, and it warns, clears the capture and stops", async (t) => {
		const warn = t.mock.method(console, "warn", () => {});
		const s = await scheduled("warm served", { reply: () => ({ ...withUsage(fauxAssistantMessage(""), usage(3, 1, 500_000)), responseModel: "fallback-model" }), settings: settingsWith({}, { idleCompaction: true }) });
		await s.fire();
		assert.equal(s.refreshes.length, 1);
		const [entry, ...others] = refreshEntries(s.chatId);
		assert.equal(others.length, 0);
		assert.equal(entry!.model, "anthropic:fallback-model");
		assert.equal(warn.mock.callCount(), 1);
		assert.ok(String(warn.mock.calls[0]!.arguments[0]).includes("served by fallback-model"));
		assert.equal(lastRequestOf(s.chatId, s.clock.t), undefined);
		assert.equal(s.calls.compactionDeps, 0);
		assert.equal(s.live().length, 0);
		assert.equal(cacheIdlePending(s.chatId), false);

		const same = await scheduled("warm served same", { reply: () => ({ ...withUsage(fauxAssistantMessage(""), usage(3, 1, 500_000)), responseModel: MODEL.id }) });
		await same.fire();
		assert.equal(refreshEntries(same.chatId)[0]!.model, MODEL_ID);
		assert.equal(same.live().length, 1, "the requested model is a hit");
		await cancelCacheIdle(same.chatId);
	});

	it("a credential change after the capture sends nothing and clears the capture", async (t) => {
		const warn = t.mock.method(console, "warn", () => {});
		for (const [label, change] of [
			["a replaced key", () => { process.env.ANTHROPIC_API_KEY = "replaced"; }],
			["a removed key", () => { delete process.env.ANTHROPIC_API_KEY; }],
		] as const) {
			const s = await scheduled(`warm credential ${label}`, { settings: settingsWith({}, { idleCompaction: true }) });
			try {
				change();
				await s.fire();
			} finally {
				process.env.ANTHROPIC_API_KEY = "fixture";
			}
			assert.equal(s.refreshes.length, 0, label);
			assert.equal(s.calls.compactionDeps, 0, `${label}: no compaction either`);
			assert.equal(lastRequestOf(s.chatId, s.clock.t), undefined, `${label}: the capture is cleared`);
			assert.equal(cacheIdlePending(s.chatId), false);
		}
		assert.equal(warn.mock.callCount(), 2);
	});

	it("a refresh keys its usage to the last assistant message before it was sent", async () => {
		const hand = handRefresh();
		const s = await scheduled("warm message id", { engine: { streamFn: hand.streamFn } });
		const firing = s.fire();
		await tick();
		assert.equal(hand.sent.length, 1, "the refresh is in flight");
		// A turn's reply lands while the refresh is in flight.
		chatStore.saveMessages(s.chatId, [...chatStore.getChat(s.chatId)!.messages, big("u3"), assistant("newer reply")]);
		hand.end(withUsage(fauxAssistantMessage(""), usage(3, 1, 500_000)));
		await firing;
		assert.equal(refreshEntries(s.chatId)[0]!.messageId, LAST_ASSISTANT_ID);
		await cancelCacheIdle(s.chatId);
	});

	for (const [label, reply] of [
		["a hit", () => withUsage(fauxAssistantMessage(""), usage(3, 1, 500_000))],
		["a miss", () => withUsage(fauxAssistantMessage(""), usage(10, 1, 0, 500_000))],
	] as const) {
		it(`a newer capture during a refresh: the old refresh (${label}) neither extends nor clears it, and schedules nothing`, async (t) => {
			t.mock.method(console, "warn", () => {});
			const hand = handRefresh();
			const s = await scheduled(`warm newer capture ${label}`, { engine: { streamFn: hand.streamFn } });
			const firing = s.fire();
			await tick();
			assert.equal(hand.sent.length, 1);
			// A newer conversation request publishes its own capture.
			const stream = createAssistantMessageEventStream();
			captureRequests(s.chatId, () => stream, () => ({ retention: undefined, level: "high" }))(MODEL, normalizeContext({ messages: [newUserMessage("newer")] }), { sessionId: s.chatId });
			stream.end(withUsage(fauxAssistantMessage("newer"), CACHED()));
			await stream.result();
			await tick();
			const newer = lastRequestOf(s.chatId, s.clock.t)!;
			assert.ok(newer.generation > s.entry.generation);
			hand.end(reply());
			await firing;
			const after = lastRequestOf(s.chatId, s.clock.t)!;
			assert.ok(after, "the newer capture is not cleared");
			assert.equal(after.generation, newer.generation);
			assert.equal(after.sentAt, newer.sentAt, "nor extended");
			assert.equal(after.expiresAt, newer.expiresAt);
			assert.equal(s.live().length, 0, "nothing scheduled");
			assert.equal(cacheIdlePending(s.chatId), false);
		});
	}

	it("the cancel resolves only once a refresh in flight has settled and recorded its usage", async () => {
		const hand = handRefresh();
		const s = await scheduled("warm cancel waits", { engine: { streamFn: hand.streamFn } });
		const firing = s.fire();
		await tick();
		assert.equal(hand.sent.length, 1);
		let settled = false;
		const waited = awaitCacheRefresh(s.chatId).then(() => { settled = true; });
		await tick();
		assert.equal(settled, false, "the refresh is still in flight");
		assert.equal(hand.sent[0]!.signal!.aborted, false, "waiting does not abort it");
		hand.end(withUsage(fauxAssistantMessage(""), usage(3, 1, 500_000)));
		await waited;
		assert.equal(refreshEntries(s.chatId).length, 1, "its usage is recorded first");
		assert.equal(s.live().length, 1, "and the idle timer stays");
		await firing;
		await cancelCacheIdle(s.chatId);
	});

	it("an unset retention resolves as Pi does: a PI_CACHE_RETENTION change after the capture stops warming", async () => {
		try {
			const same = await scheduled("warm env unchanged");
			assert.equal(same.entry.retention, "short");
			await same.fire();
			assert.equal(same.refreshes.length, 1);
			cancelCacheIdle(same.chatId);
			const changed = await scheduled("warm env changed");
			process.env.PI_CACHE_RETENTION = "long";
			await changed.fire();
			assert.equal(changed.refreshes.length, 0);
			assert.equal(cacheIdlePending(changed.chatId), false);
		} finally {
			delete process.env.PI_CACHE_RETENTION;
		}
	});

	it("a refresh aborted by a new turn records reported usage only and stops quietly", async (t) => {
		const warn = t.mock.method(console, "warn", () => {});
		for (const [label, reported, recorded] of [["with usage", usage(4, 0, 200), 1], ["without usage", zeroUsage(), 0]] as const) {
			const s = await scheduled(`warm aborted ${label}`, {
				reply: () => null,
				abortedReply: () => withUsage(fauxAssistantMessage("", { stopReason: "aborted" }), reported),
			});
			const firing = s.fire();
			await tick();
			assert.equal(s.refreshes.length, 1, "the refresh is in flight");
			const signal = s.refreshes[0]!.options.signal!;
			assert.equal(signal.aborted, false);
			const cancelled = cancelCacheIdle(s.chatId); // what chat-handler does when a turn is admitted
			assert.equal(signal.aborted, true);
			await cancelled;
			assert.equal(refreshEntries(s.chatId).length, recorded, `${label}: recorded before the cancel resolves`);
			await firing;
			assert.ok(lastRequestOf(s.chatId, s.clock.t), `${label}: the capture is kept`);
			assert.equal(s.live().length, 0);
			assert.equal(cacheIdlePending(s.chatId), false);
		}
		assert.equal(warn.mock.callCount(), 0);
	});
});

// ── holds ───────────────────────────────────────────────────────────────────

describe("holding the chat while a turn's input is admitted", () => {
	it("a timer paused on credential resolution sends nothing while the chat is held, and the compaction gate never runs beside a refresh", async () => {
		await withCredentialHook(async (hook) => {
			const s = await scheduled("hold paused credential");
			const lookup = gate();
			hook.lookup = () => { hook.lookup = undefined; return lookup.promise; };
			const firing = s.fire();
			await tick();
			assert.equal(hook.lookup, undefined, "the check waits on the credential lookup");
			// What chat-handler does for a turn's input.
			const release = holdCacheIdle(s.chatId);
			try {
				await awaitCacheRefresh(s.chatId);
				lookup.open();
				await firing;
				assert.equal(s.refreshes.length, 0, "no refresh while the chat is held");
				assert.equal(s.live()[0]?.at, s.clock.t + HELD_RETRY_MS, "the check is set again");
				// The gate compacts, and the next check falls due meanwhile.
				let refreshesDuringGate: number | undefined;
				await ensureCompacted({ ...s.host.compactionDeps(s.chatId)!, thresholdTokens: 1, summarize: async () => {
					await s.fire();
					refreshesDuringGate = s.refreshes.length;
					return { summary: "TEXT SUMMARY", usage: usage(1_000, 100) };
				} }, s.chatId);
				assert.equal(refreshesDuringGate, 0, "no refresh beside the gate");
				assert.ok(markerOf(s.chatId), "the gate compacted");
				await cancelCacheIdle(s.chatId);
			} finally {
				release();
			}
			assert.equal(s.refreshes.length, 0);
			assert.equal(cacheIdleHeld(s.chatId), false);
		});
	});

	it("a timer that fires while the chat is held checks again 5 seconds later, and sends once the hold is released", async () => {
		const s = await scheduled("hold retry");
		const firstAt = s.live()[0]!.at;
		const release = holdCacheIdle(s.chatId);
		await s.fire();
		assert.equal(s.refreshes.length, 0);
		assert.equal(s.live()[0]!.at, firstAt + HELD_RETRY_MS);
		await s.fire();
		assert.equal(s.refreshes.length, 0, "still held");
		assert.equal(s.live()[0]!.at, firstAt + 2 * HELD_RETRY_MS);
		release();
		await s.fire();
		assert.equal(s.refreshes.length, 1, "sent once the hold is released");
		await cancelCacheIdle(s.chatId);
	});

	it("held checks stop when the capture would have expired by the next one, and keep the capture", async () => {
		const s = await scheduled("hold until expiry");
		const release = holdCacheIdle(s.chatId);
		try {
			while (s.live().length) await s.fire();
		} finally {
			release();
		}
		assert.equal(s.refreshes.length, 0);
		assert.equal(s.clock.t, s.entry.expiresAt - HELD_RETRY_MS, "the last check ran 5 seconds before expiry");
		assert.ok(lastRequestOf(s.chatId, s.clock.t), "the capture is kept");
		assert.equal(cacheIdlePending(s.chatId), false);
	});

	it("a held chat starts no idle compaction until the hold is released", async () => {
		const s = await scheduled("hold idle compaction", { settings: settingsWith({ enabled: false }, { idleCompaction: true }) });
		const release = holdCacheIdle(s.chatId);
		await s.fire();
		assert.equal(compactionInFlight(s.chatId), false);
		assert.equal(s.calls.compactionDeps, 0);
		assert.equal(s.live().length, 1, "the check is set again");
		release();
		await s.fire();
		await awaitCompaction(s.chatId);
		assert.equal(s.calls.prefix.length, 1);
	});

	it("overlapping holds release independently, and a second call to a release does nothing", () => {
		const chatId = "overlapping holds";
		const first = holdCacheIdle(chatId);
		const second = holdCacheIdle(chatId);
		first();
		assert.equal(cacheIdleHeld(chatId), true);
		first();
		assert.equal(cacheIdleHeld(chatId), true, "the first release counts once");
		second();
		assert.equal(cacheIdleHeld(chatId), false);
	});
});

// ── refresh deadline ────────────────────────────────────────────────────────

describe("refresh deadline", () => {
	it("a refresh that never settles is a miss at its deadline, and a wait for it ends 5 seconds after the abort", async (t) => {
		const warn = t.mock.method(console, "warn", () => {});
		const stuck = stuckRefresh();
		const s = await scheduled("deadline stuck", { engine: { streamFn: stuck.streamFn } });
		const firing = s.fire();
		await tick();
		assert.equal(stuck.sent.length, 1);
		let waited = false;
		const waiting = awaitCacheRefresh(s.chatId).then(() => { waited = true; });
		await s.runAfter(REFRESH_DEADLINE_MS);
		assert.equal(stuck.sent[0]!.signal!.aborted, true, "the deadline aborts the request");
		assert.equal(lastRequestOf(s.chatId, s.clock.t), undefined, "the capture is cleared");
		assert.equal(cacheIdlePending(s.chatId), false);
		assert.match(String(warn.mock.calls[0]?.arguments[0]), /did not finish within 60 seconds/);
		await tick();
		assert.equal(waited, false, "the wait lasts until 5 seconds after the abort");
		await s.runAfter(ABORTED_REFRESH_WAIT_MS);
		await waiting;
		assert.ok(String(warn.mock.calls[1]?.arguments[0]).startsWith(`[chat ${s.chatId}] an aborted prompt cache refresh`));
		// The refresh settles late: its usage keys to the reply read before it
		// was sent, and nothing else changes.
		stuck.end(withUsage(fauxAssistantMessage(""), usage(3, 1, 500_000)));
		await firing;
		const [entry, ...others] = refreshEntries(s.chatId);
		assert.equal(others.length, 0);
		assert.equal(entry!.messageId, LAST_ASSISTANT_ID);
		assert.equal(lastRequestOf(s.chatId, s.clock.t), undefined);
		assert.equal(s.live().length, 0, "nothing scheduled");
		assert.equal(warn.mock.callCount(), 2);
	});

	it("a refresh that ends on the deadline's abort records its reported usage and is a miss", async (t) => {
		const warn = t.mock.method(console, "warn", () => {});
		const s = await scheduled("deadline aborted", { reply: () => null, abortedReply: () => withUsage(fauxAssistantMessage("", { stopReason: "aborted" }), usage(4, 0, 200)) });
		const firing = s.fire();
		await tick();
		await s.runAfter(REFRESH_DEADLINE_MS);
		await firing;
		assert.equal(refreshEntries(s.chatId).length, 1, "its usage is recorded");
		assert.equal(lastRequestOf(s.chatId, s.clock.t), undefined, "the capture is cleared");
		assert.equal(cacheIdlePending(s.chatId), false);
		assert.equal(s.live().length, 0);
		assert.equal(warn.mock.callCount(), 1);
	});

	it("a cancel stops waiting 5 seconds after its abort; the late refresh records its usage and leaves the newer capture alone", async (t) => {
		const warn = t.mock.method(console, "warn", () => {});
		const stuck = stuckRefresh();
		const s = await scheduled("deadline cancel", { engine: { streamFn: stuck.streamFn } });
		const firing = s.fire();
		await tick();
		let cancelled = false;
		const cancelling = cancelCacheIdle(s.chatId).then(() => { cancelled = true; });
		assert.equal(stuck.sent[0]!.signal!.aborted, true);
		await tick();
		assert.equal(cancelled, false, "the cancel waits");
		await s.runAfter(ABORTED_REFRESH_WAIT_MS);
		await cancelling;
		assert.equal(warn.mock.callCount(), 1);
		assert.ok(String(warn.mock.calls[0]!.arguments[0]).startsWith(`[chat ${s.chatId}] an aborted prompt cache refresh`));
		// The turn's request publishes a newer capture.
		const stream = createAssistantMessageEventStream();
		captureRequests(s.chatId, () => stream, () => ({ retention: undefined, level: "high" }))(MODEL, normalizeContext({ messages: [newUserMessage("newer")] }), { sessionId: s.chatId });
		stream.end(withUsage(fauxAssistantMessage("newer"), CACHED()));
		await stream.result();
		await tick();
		const newer = lastRequestOf(s.chatId, s.clock.t)!;
		assert.ok(newer.generation > s.entry.generation);
		stuck.end(withUsage(fauxAssistantMessage(""), usage(3, 1, 500_000)));
		await firing;
		assert.equal(refreshEntries(s.chatId)[0]!.messageId, LAST_ASSISTANT_ID);
		const after = lastRequestOf(s.chatId, s.clock.t)!;
		assert.equal(after.generation, newer.generation, "the newer capture is not cleared");
		assert.equal(after.sentAt, newer.sentAt, "nor extended");
		assert.equal(after.expiresAt, newer.expiresAt);
		assert.equal(s.live().length, 0, "nothing scheduled");
		assert.equal(cacheIdlePending(s.chatId), false);
	});
});

// ── idle compaction ─────────────────────────────────────────────────────────

describe("idle compaction", () => {
	const idleOnly = (idleThresholdTokens = 40_000) => settingsWith({ enabled: false }, { idleCompaction: true, idleThresholdTokens });

	it("runs only above the idle threshold, on the cached prefix, and schedules nothing after it", async () => {
		const below = await scheduled("idle below", { settings: idleOnly(10_000_000), compaction: { thresholdTokens: 10_000_000 } });
		await below.fire();
		await awaitCompaction(below.chatId);
		assert.equal(below.calls.prefix.length + below.calls.text, 0);
		assert.equal(markerOf(below.chatId), null);

		let release: () => void = () => {};
		const sent: PrefixSummaryRequest[] = [];
		const s = await scheduled("idle above", { settings: idleOnly(), compaction: { summarizePrefix: async (request) => {
			sent.push(request);
			await new Promise<void>((resolve) => { release = resolve; });
			return withUsage(fauxAssistantMessage([fauxText(SUMMARY)]), usage(10, 200, 50_000));
		} } });
		const [timer] = s.live();
		await s.fire();
		assert.ok(compactionInFlight(s.chatId), "the same in-flight registry the turn-start gate awaits");
		while (!sent.length) await tick();
		release();
		await awaitCompaction(s.chatId);
		assert.equal(sent.length, 1);
		assert.equal(s.calls.text, 0);
		assert.ok(markerOf(s.chatId)!.content.endsWith(SUMMARY));
		assert.equal(sent[0]!.context.messages.length, s.entry.context.messages.length + 2, "the capture, its reply and the instruction");
		assert.equal(s.timers.length, 1, "no timer after the first");
		assert.equal(timer!.fired, true);
		assert.equal(cacheIdlePending(s.chatId), false);
	});

	it("uses the smaller of the idle threshold and the effective threshold", async () => {
		const s = await scheduled("idle threshold min", { settings: idleOnly(), compaction: { thresholdTokens: 10_000_000 } });
		await s.fire();
		await awaitCompaction(s.chatId);
		assert.equal(s.calls.prefix.length, 1, "the large effective threshold does not block it");
		// The projected context (about 500,000 tokens) sits between an
		// effective threshold of 100,000 and an idle threshold of 10,000,000.
		const between = await scheduled("idle threshold effective below", { settings: idleOnly(10_000_000), compaction: { thresholdTokens: 100_000 } });
		await between.fire();
		await awaitCompaction(between.chatId);
		assert.equal(between.calls.prefix.length, 1, "the smaller effective threshold applies");
		assert.ok(markerOf(between.chatId));
	});

	it("requirePrefix: nothing is summarised when the prefix request cannot be built", async () => {
		const events: boolean[] = [];
		const s = await scheduled("idle no prefix", { settings: idleOnly(), compaction: { engine: { model: MODEL, level: "low" } as PiEngine } });
		const off = subscribe((event) => { if (event.type === "compaction-changed" && event.chatId === s.chatId) events.push(event.running); });
		await s.fire();
		await awaitCompaction(s.chatId);
		off();
		assert.equal(s.calls.compactionDeps, 1);
		assert.equal(s.calls.prefix.length, 0);
		assert.equal(s.calls.text, 0, "no text summary either");
		assert.equal(markerOf(s.chatId), null);
		assert.deepEqual(events, [], "no running status is announced");
		assert.ok(lastRequestOf(s.chatId, s.clock.t), "the capture is untouched");
	});

	it("requirePrefix: an unusable prefix reply sends no text call and records an attempt", async () => {
		const s = await scheduled("idle prefix unusable", { settings: idleOnly(), prefixReply: () => withUsage(fauxAssistantMessage("Let's keep going!"), usage(10, 20, 50_000)) });
		await s.fire();
		await awaitCompaction(s.chatId);
		assert.equal(s.calls.prefix.length, 1);
		assert.equal(s.calls.text, 0);
		assert.equal(markerOf(s.chatId), null);
		const turns = chatStore.getChat(s.chatId)!.turns ?? [];
		assert.deepEqual(turns.map((turn) => turn.kind), ["compaction-attempt"]);
		assert.deepEqual(turns[0]!.steps.map((step) => [step.inputTokens, step.outputTokens, step.cacheReadTokens]), [[10, 20, 50_000]]);
	});

	for (const label of ["session deletion", "shutdown"] as const) {
		it(`requirePrefix: ${label} during the prefix call sends nothing further`, async () => {
			let release = undefined as (() => void) | undefined;
			const s = await scheduled(`idle prefix ${label}`, { settings: idleOnly(), compaction: { summarizePrefix: async () => {
				await new Promise<void>((resolve) => { release = resolve; });
				return withUsage(fauxAssistantMessage("Let's keep going!"), usage(10, 20, 50_000));
			} } });
			await s.fire();
			assert.ok(compactionInFlight(s.chatId));
			while (!release) await tick();
			const shutdown = shutdownState();
			if (label === "session deletion") assert.equal((await deleteChatSession(s.chatId, "preserve-graph")).ok, true);
			else {
				shutdown.draining = true;
				cancelAllCacheIdle();
			}
			try {
				release();
				await awaitCompaction(s.chatId);
			} finally {
				shutdown.draining = false;
			}
			assert.equal(s.calls.text, 0);
			assert.equal(s.live().length, 0);
			assert.equal(cacheIdlePending(s.chatId), false);
		});
	}

	it("requirePrefix: shutdown that begins during the credential lookup sends no prefix request", async () => {
		await withCredentialHook(async (hook) => {
			const s = await scheduled("idle prefix drain during lookup", { settings: idleOnly() });
			let lookups = 0;
			// The check's own lookup comes first; the compaction's is second.
			hook.lookup = () => { if (++lookups === 2) shutdownState().draining = true; };
			try {
				await s.fire();
				await awaitCompaction(s.chatId);
			} finally {
				shutdownState().draining = false;
				hook.lookup = undefined;
			}
			assert.equal(lookups, 2);
			assert.equal(s.calls.prefix.length, 0, "the prefix request is not sent");
			assert.equal(s.calls.text, 0);
			assert.equal(markerOf(s.chatId), null);
			assert.equal(cacheIdlePending(s.chatId), false);
		});
	});

	it("uses the cached prefix whatever the prefixSummary setting says", async () => {
		for (const prefixSummary of [false, true]) {
			const s = await scheduled(`idle prefixSummary ${prefixSummary}`, { settings: settingsWith({ enabled: false }, { idleCompaction: true, idleThresholdTokens: 40_000, prefixSummary }), compaction: { prefixSummary } });
			await s.fire();
			await awaitCompaction(s.chatId);
			assert.equal(s.calls.prefix.length, 1, String(prefixSummary));
			assert.equal(s.calls.text, 0, String(prefixSummary));
		}
	});

	it("a prefix reply that read less than 90% of the captured prompt warns with both numbers and is still used", async (t) => {
		const warn = t.mock.method(console, "warn", () => {});
		const s = await scheduled("idle partial miss", { settings: idleOnly(), prefixReply: () => withUsage(fauxAssistantMessage([fauxText(SUMMARY)]), usage(100_000, 200, 400_000, 10)) });
		await s.fire();
		await awaitCompaction(s.chatId);
		const misses = warn.mock.calls.filter((call) => String(call.arguments[0]).includes("missed part of the cache"));
		assert.equal(misses.length, 1);
		const text = String(misses[0]!.arguments[0]);
		assert.ok(text.includes(s.chatId) && text.includes("read 400000 cached tokens of the 500010-token captured prompt"), text);
		assert.ok(markerOf(s.chatId)!.content.endsWith(SUMMARY));
	});

	it("with both on, the session is warmed until the window ends, then compacted once", async () => {
		const s = await scheduled("warm then compact", { settings: settingsWith({ windowMinutes: 5 }, { idleCompaction: true }) });
		await s.fire();
		assert.equal(s.refreshes.length, 1);
		assert.equal(s.calls.compactionDeps, 0);
		await s.fire();
		await awaitCompaction(s.chatId);
		assert.equal(s.refreshes.length, 1);
		assert.equal(s.calls.prefix.length, 1, "the refreshed entry is still warm for the prefix request");
		assert.ok(markerOf(s.chatId));
		assert.equal(s.live().length, 0);
		assert.equal(cacheIdlePending(s.chatId), false);
	});
});

// ── cancelling ──────────────────────────────────────────────────────────────

describe("cancelling", () => {
	it("deleting the session clears its timer", async () => {
		const s = await scheduled("cancel delete");
		assert.equal(s.live().length, 1);
		const outcome = await deleteChatSession(s.chatId, "preserve-graph");
		assert.equal(outcome.ok, true);
		assert.equal(s.live().length, 0);
		assert.equal(cacheIdlePending(s.chatId), false);
	});

	it("deleting the session aborts a refresh in flight", async () => {
		const s = await scheduled("cancel delete refresh", { reply: () => null, abortedReply: () => withUsage(fauxAssistantMessage("", { stopReason: "aborted" }), usage(4, 0, 200)) });
		const firing = s.fire();
		await tick();
		const outcome = await deleteChatSession(s.chatId, "preserve-graph");
		assert.equal(outcome.ok, true);
		assert.equal(s.refreshes[0]!.options.signal!.aborted, true);
		await firing;
		assert.equal(cacheIdlePending(s.chatId), false);
	});

	it("server shutdown clears every timer, including the capture expiry timers, and aborts every refresh", () => {
		const url = (file: string) => JSON.stringify(new URL(`../src/server/${file}`, import.meta.url).href);
		const fixture = fs.mkdtempSync(path.join(directory, "shutdown-"));
		try {
			const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
				import assert from 'node:assert/strict';
				const { captureRequests } = await import(${url("last-request.ts")});
				const { cacheIdlePending, scheduleCacheIdle } = await import(${url("cache-idle.ts")});
				const { eventsResponse } = await import(${url("events-stream.ts")});
				const window = eventsResponse().body.getReader();
				const model = { provider: 'anthropic', api: 'anthropic-messages', id: 'm', promptCache: { short: 300 }, cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } };
				const reply = { role: 'assistant', content: [], stopReason: 'stop', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 500000, totalTokens: 500002, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
				const signals = [];
				const timers = [];
				let t = performance.now();
				const clock = { now: () => t, setTimer: (check, at) => { const timer = { check, cleared: false }; timers.push(timer); return timer; }, clearTimer: (timer) => { timer.cleared = true; } };
				const engine = { model, streamFn: (m, c, options) => { signals.push(options.signal); return { result: () => new Promise((resolve) => options.signal.addEventListener('abort', () => resolve({ ...reply, stopReason: 'aborted', usage: { ...reply.usage, input: 0, output: 0, cacheWrite: 0 } }))) }; } };
				const host = {
					chatStore: { getChat: () => undefined, appendTurnUsage: () => {} },
					conversationSpec: () => ({ provider: 'anthropic', id: 'm' }),
					backgroundAllowed: () => true,
					engineFor: () => engine,
					cacheRetention: () => undefined,
					settings: () => ({ cacheWarming: { enabled: true, windowMinutes: 30 }, compaction: { thresholdTokens: 150000, includeReasoning: false, prefixSummary: false, idleCompaction: false, idleThresholdTokens: 80000 } }),
					compactionDeps: () => null,
					clock,
				};
				const expiryTimers = [];
				const expiry = { setTimer: () => { const timer = { cleared: false }; expiryTimers.push(timer); return timer; }, clearTimer: (timer) => { timer.cleared = true; } };
				for (const chatId of ['waiting', 'refreshing']) {
					captureRequests(chatId, () => ({ result: () => Promise.resolve(reply) }), () => ({ retention: undefined, level: undefined }), undefined, expiry)(model, { messages: [] });
					await new Promise((resolve) => setImmediate(resolve));
					scheduleCacheIdle(chatId, host);
				}
				t += 270000;
				const firing = timers[1].check();
				await new Promise((resolve) => setImmediate(resolve));
				assert.equal(signals.length, 1, 'one refresh in flight');
				assert.equal(expiryTimers.filter((timer) => !timer.cleared).length, 2, 'each capture has an expiry timer');
				process.emit('SIGTERM');
				assert.equal(timers[0].cleared, true);
				assert.equal(expiryTimers.every((timer) => timer.cleared), true, 'shutdown clears the capture expiry timers');
				assert.equal(signals[0].aborted, true);
				await firing;
				assert.equal(cacheIdlePending('waiting'), false);
				assert.equal(cacheIdlePending('refreshing'), false);
				const set = timers.length;
				scheduleCacheIdle('waiting', host);
				assert.equal(cacheIdlePending('waiting'), false, 'no scheduling while the server drains');
				assert.equal(timers.length, set, 'and no timer is set');
				assert.equal((await window.read()).done, true);
			`], { encoding: "utf8", timeout: 20_000, env: { ...originalEnv, NODE_ENV: "test", LH_DATA_DIR: fixture, LH_AUTH_FILE: path.join(fixture, "auth.json"), ANTHROPIC_API_KEY: "fixture" } });
			assert.equal(child.status, 0, child.stderr || String(child.error));
		} finally {
			fs.rmSync(fixture, { recursive: true, force: true });
		}
	});
});

// ── the chat handler ────────────────────────────────────────────────────────

describe("chat-handler wiring", () => {
	type HandlerSettings = Parameters<typeof writeSettings>[0];
	/** The stored settings of a handler test: the fixture model on the Strong
	 *  slot, plus `extra`. */
	const handlerSettings = (extra: Partial<HandlerSettings> = {}): HandlerSettings => ({ version: 1, graph: { enabled: false }, models: { strong: { model: { provider: "anthropic", id: MODEL.id } } }, ...extra });
	/** Warming on, so the turn captures its requests and settle schedules the
	 *  idle check. */
	const WARMING_ON: Partial<HandlerSettings> = { cacheWarming: { enabled: true } };

	it("a settled turn schedules the idle check and the next turn cancels it before any request", async () => {
		// The capture keeps only the direct Anthropic route, so the fixture
		// stands in for the built-in Anthropic provider until the test ends.
		const builtin = piModels().getProvider("anthropic")!;
		const chat = chatStore.createChat("handler idle cache");
		const pendingAtRequest: boolean[] = [];
		const stream: StreamFunction = (m, c, options) => {
			pendingAtRequest.push(cacheIdlePending(chat.id));
			return faux.streamSimple(m, c, options);
		};
		piModels().setProvider(createProvider({ id: "anthropic", models: [MODEL], auth: { apiKey: { name: "fixture", resolve: async () => ({ auth: {} }) } }, api: { stream, streamSimple: stream } }));
		try {
			writeSettings(handlerSettings(WARMING_ON));
			const turn = async (text: string) => {
				faux.setResponses([fauxAssistantMessage([fauxText(`reply to ${text}`)])]);
				const response = await handleChatInput(chat.id, { type: "text", text }, (options) => createTeacherAgent(undefined, options));
				assert.equal(response.status, 200, await response.clone().text());
				const handle = runningTurn(chat.id);
				if (handle) await new Response(handle.subscribe()).text();
			};
			await turn("first");
			assert.ok(lastRequestOf(chat.id), "the turn's request was captured");
			assert.ok(cacheIdlePending(chat.id), "settle scheduled the idle check");
			await turn("second");
			assert.deepEqual(pendingAtRequest, [false, false], "the second turn cancelled it before its request");
			assert.ok(cacheIdlePending(chat.id), "and its settle scheduled a new one");
		} finally {
			await cancelCacheIdle(chat.id);
			piModels().setProvider(builtin);
		}
	});

	/** A chat whose turns run through the handler on a fixture Anthropic
	 * provider. `order` records each conversation request as "turn request",
	 * or "turn request while held" when the idle manager is still held. The
	 * provider's credential lookup first awaits `hook.lookup` when one is
	 * set, and `hook.lookups` counts the lookups. The turns run under
	 * `settings`. */
	async function handlerChat(label: string, run: (chat: { id: string }, turn: (text: string) => Promise<Response>, order: string[], hook: CredentialHook) => Promise<void>, settings = handlerSettings(WARMING_ON)) {
		const builtin = piModels().getProvider("anthropic")!;
		const chat = chatStore.createChat(label);
		const order: string[] = [];
		const hook: CredentialHook = { lookups: 0 };
		const stream: StreamFunction = (m, c, options) => {
			order.push(cacheIdleHeld(chat.id) ? "turn request while held" : "turn request");
			return faux.streamSimple(m, c, options);
		};
		piModels().setProvider(createProvider({ id: "anthropic", models: [MODEL], auth: { apiKey: { name: "fixture", resolve: async () => { hook.lookups!++; await hook.lookup?.(); return { auth: {} }; } } }, api: { stream, streamSimple: stream } }));
		try {
			writeSettings(settings);
			const turn = async (text: string) => {
				faux.setResponses([fauxAssistantMessage([fauxText(`reply to ${text}`)])]);
				const response = await handleChatInput(chat.id, { type: "text", text }, (options) => createTeacherAgent(undefined, options));
				const handle = runningTurn(chat.id);
				if (handle) await new Response(handle.subscribe()).text();
				return response;
			};
			await run(chat, turn, order, hook);
		} finally {
			await cancelCacheIdle(chat.id);
			piModels().setProvider(builtin);
		}
	}

	it("a cached thinking-only reply saved as an error never schedules warming", async () => {
		await handlerChat("cached thinking", async (chat) => {
			faux.setResponses([fauxAssistantMessage([fauxThinking("No visible reply")], { stopReason: "length" })]);
			const response = await handleChatInput(chat.id, { type: "text", text: "offline" }, options => createTeacherAgent(undefined, options));
			assert.equal(response.status, 200);
			const handle = runningTurn(chat.id);
			if (handle) await new Response(handle.subscribe()).text();
			const failed = chatStore.getChat(chat.id)!.messages.at(-1);
			assert.equal(failed?.role, "assistant");
			assert.equal(failed.stopReason, "error");
			assert.ok(failed.usage.cacheRead + failed.usage.cacheWrite >= 9 * Math.max(1, failed.usage.input));
			assert.equal(lastRequestOf(chat.id), undefined);
			assert.equal(cacheIdlePending(chat.id), false);
		});
	});

	it("with the three cache switches off, a turn captures nothing, sets no idle timer and makes no extra credential lookup", async () => {
		const stored = () => (globalThis as { __lhLastRequest?: Map<string, unknown> }).__lhLastRequest;
		await handlerChat("handler switches off", async (chat, turn, order, hook) => {
			assert.equal((await turn("first")).status, 200);
			assert.deepEqual(order, ["turn request"]);
			assert.equal(hook.lookups, 1, "only the request's own credential lookup");
			assert.equal(stored()?.has(chat.id) ?? false, false, "no capture entry");
			assert.equal(cacheIdlePending(chat.id), false, "settle set no idle timer");
		}, handlerSettings());
	});

	it("a cache switch turned on takes effect from the next turn, and a turn with all three off clears the earlier capture", async () => {
		const stored = () => (globalThis as { __lhLastRequest?: Map<string, unknown> }).__lhLastRequest;
		await handlerChat("handler switches toggled", async (chat, turn, order, hook) => {
			assert.equal((await turn("off")).status, 200);
			assert.equal(stored()?.has(chat.id) ?? false, false);
			for (const extra of [{ compaction: { prefixSummary: true } }, WARMING_ON, { compaction: { idleCompaction: true } }]) {
				writeSettings(handlerSettings(extra));
				order.length = 0;
				hook.lookups = 0;
				assert.equal((await turn(`on ${JSON.stringify(extra)}`)).status, 200);
				assert.deepEqual(order, ["turn request"]);
				assert.equal(hook.lookups, 2, "the request's lookup and the capture's");
				assert.ok(lastRequestOf(chat.id), `${JSON.stringify(extra)}: the turn's request was captured`);
				assert.ok(cacheIdlePending(chat.id), `${JSON.stringify(extra)}: settle scheduled the idle check`);
				writeSettings(handlerSettings());
				assert.equal((await turn("off again")).status, 200);
				assert.equal(stored()?.has(chat.id) ?? false, false, "the earlier capture is cleared");
				assert.equal(cacheIdlePending(chat.id), false);
			}
		}, handlerSettings());
	});

	it("a refresh still settling when a turn's input arrives: the turn's first request waits for it, and its usage keys to the old reply", async () => {
		await handlerChat("handler refresh settling", async (chat, turn, order) => {
			assert.equal((await turn("first")).status, 200);
			const entry = lastRequestOf(chat.id)!;
			assert.ok(entry);
			const firstReply = chatStore.getChat(chat.id)!.messages.findLast((message) => message.role === "assistant")!;
			const hand = handRefresh();
			const time = fakeClock(entry.sentAt);
			scheduleCacheIdle(chat.id, hostFor(chat.id, time.clock, { engine: { level: entry.level, streamFn: hand.streamFn } }).host);
			const firing = time.fire();
			await tick();
			assert.equal(hand.sent.length, 1, "the refresh is in flight");
			order.length = 0;
			const second = turn("second");
			for (let i = 0; i < 5; i++) await tick();
			assert.equal(order.length, 0, "the turn sends nothing while the refresh is in flight");
			order.push("refresh settled");
			hand.end(withUsage(fauxAssistantMessage(""), usage(3, 1, promptTokensOf(entry.reply.usage))));
			assert.equal((await second).status, 200);
			await firing;
			assert.deepEqual(order, ["refresh settled", "turn request"]);
			const [refreshEntry, ...others] = refreshEntries(chat.id);
			assert.equal(others.length, 0);
			assert.equal(refreshEntry!.messageId, firstReply.id, "keyed to the reply before the refresh, not the new turn's");
		});
	});

	it("a rejected input leaves the idle timer in place and releases its hold, so the idle policy continues", async () => {
		await handlerChat("handler rejected input", async (chat, turn) => {
			assert.equal((await turn("first")).status, 200);
			const entry = lastRequestOf(chat.id)!;
			const time = fakeClock(entry.sentAt);
			const h = hostFor(chat.id, time.clock, { engine: { level: entry.level } });
			scheduleCacheIdle(chat.id, h.host);
			assert.equal(time.live().length, 1);
			// Another owner holds the chat, so the turn is refused at admission.
			assert.ok(beginTurn(chat.id));
			try {
				assert.equal((await turn("refused")).status, 409);
			} finally {
				endTurn(chat.id);
			}
			assert.equal(time.live().length, 1, "the timer is still set");
			assert.ok(cacheIdlePending(chat.id));
			assert.equal(cacheIdleHeld(chat.id), false, "the hold is released");
			await time.fire();
			assert.equal(h.refreshes.length, 1, "the next check sends its refresh");
		});
	});

	it("no exit leaks the hold: an unknown chat, a rejected input, overlapping refused inputs and an admitted turn", async () => {
		const unknown = handleChatInput("no such chat", { type: "text", text: "hello" });
		assert.equal(cacheIdleHeld("no such chat"), true, "the hold is taken before the first await");
		assert.equal((await unknown).status, 404);
		assert.equal(cacheIdleHeld("no such chat"), false, "an early return releases it");
		await handlerChat("handler hold exits", async (chat, turn, order) => {
			const admitted = turn("first");
			assert.equal(cacheIdleHeld(chat.id), true);
			assert.equal((await admitted).status, 200);
			assert.deepEqual(order, ["turn request"], "released before the turn's first request");
			assert.equal(cacheIdleHeld(chat.id), false);
			assert.equal((await handleChatInput(chat.id, { type: "retry" })).status, 400);
			assert.equal(cacheIdleHeld(chat.id), false, "a rejected input releases it");
			assert.ok(beginTurn(chat.id));
			try {
				const both = Promise.all([turn("refused a"), turn("refused b")]);
				assert.equal(cacheIdleHeld(chat.id), true);
				assert.deepEqual((await both).map((response) => response.status), [409, 409]);
			} finally {
				endTurn(chat.id);
			}
			assert.equal(cacheIdleHeld(chat.id), false, "both overlapping holds are released");
		});
	});

	it("a timer paused on credential resolution when a turn's input arrives sends no refresh beside the turn", async () => {
		await handlerChat("handler paused credential", async (chat, turn, order, hook) => {
			assert.equal((await turn("first")).status, 200);
			const entry = lastRequestOf(chat.id)!;
			const time = fakeClock(entry.sentAt);
			const refreshes: boolean[] = [];
			const hand = handRefresh();
			scheduleCacheIdle(chat.id, hostFor(chat.id, time.clock, { engine: { level: entry.level, streamFn: (m, c, o) => { refreshes.push(cacheIdleHeld(chat.id)); return hand.streamFn(m, c, o); } } }).host);
			const lookup = gate();
			hook.lookup = () => { hook.lookup = undefined; return lookup.promise; };
			const firing = time.fire();
			await tick();
			assert.equal(hook.lookup, undefined, "the check waits on the credential lookup");
			order.length = 0;
			const second = turn("second");
			assert.equal(cacheIdleHeld(chat.id), true);
			lookup.open();
			assert.equal((await second).status, 200);
			await firing;
			assert.deepEqual(refreshes, [], "no refresh is sent");
			assert.deepEqual(order, ["turn request"]);
			assert.equal(time.live().length, 0, "the admitted turn cleared the idle check");
		});
	});

	it("a turn waiting on a refresh that never settles goes ahead 5 seconds after the deadline aborts it", async (t) => {
		const warn = t.mock.method(console, "warn", () => {});
		await handlerChat("handler stuck refresh", async (chat, turn, order) => {
			assert.equal((await turn("first")).status, 200);
			const entry = lastRequestOf(chat.id)!;
			const stuck = stuckRefresh();
			const time = fakeClock(entry.sentAt);
			scheduleCacheIdle(chat.id, hostFor(chat.id, time.clock, { engine: { level: entry.level, streamFn: stuck.streamFn } }).host);
			const firing = time.fire();
			await tick();
			assert.equal(stuck.sent.length, 1, "the refresh is in flight");
			order.length = 0;
			const second = turn("second");
			for (let i = 0; i < 5; i++) await tick();
			assert.deepEqual(order, [], "the turn waits for the refresh");
			await time.runAfter(REFRESH_DEADLINE_MS);
			for (let i = 0; i < 5; i++) await tick();
			assert.deepEqual(order, [], "and for 5 seconds after the deadline aborts it");
			await time.runAfter(ABORTED_REFRESH_WAIT_MS);
			assert.equal((await second).status, 200);
			assert.deepEqual(order, ["turn request"]);
			assert.ok(warn.mock.calls.some((call) => String(call.arguments[0]).startsWith(`[chat ${chat.id}] an aborted prompt cache refresh`)), "the wait's end is logged for the chat");
			stuck.end(withUsage(fauxAssistantMessage(""), zeroUsage()));
			await firing;
		});
	});
});

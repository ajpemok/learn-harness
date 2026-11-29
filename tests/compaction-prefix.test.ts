/**
 * Prefix-sharing compaction summaries. While the provider's cache entry for
 * the chat's last conversation request is alive, the summary request is that
 * request plus the messages since and one instruction. Otherwise, or when
 * that reply is unusable, the text summary runs with caching turned off.
 *
 * Fake providers and injected functions only: no network.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import {
	createAssistantMessageEventStream,
	createFauxCore,
	createProvider,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	normalizeContext,
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type CacheRetention,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type StreamFunction,
	type Usage,
} from "@earendil-works/pi-ai";
import { streamSimple as anthropicStreamSimple } from "@earendil-works/pi-ai/api/anthropic-messages";
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";

// Isolation before any store or runtime import.
const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lh-compaction-prefix-"));
const originalEnv = process.env, originalFetch = globalThis.fetch;
process.env = { PATH: originalEnv.PATH, HOME: directory, NODE_ENV: "test", NODE_TEST_CONTEXT: originalEnv.NODE_TEST_CONTEXT, LH_DATA_DIR: directory, LH_AUTH_FILE: path.join(directory, "auth.json"), ANTHROPIC_API_KEY: "fixture" };
fs.writeFileSync(process.env.LH_AUTH_FILE!, "{}");
globalThis.fetch = async () => { throw new Error("CLOSED: unexpected network request"); };
const { chatStore } = await import("../src/store/chats.ts");
const { ensureCompacted, kickCompaction, awaitCompaction, PREFIX_SUFFIX_BLOCK_LIMIT, PREFIX_SUMMARY_DEADLINE_MS, SummaryFailedError, subagentSummarizer } = await import("../src/server/compaction.ts");
import type { CompactionDeps, PrefixSummaryRequest } from "../src/server/compaction.ts";
const { cacheReplayRoute, captureRequests, credentialFingerprint, lastRequestOf, clearLastRequest, refreshLastRequest } = await import("../src/server/last-request.ts");
import type { EngineRequestState, LastRequest } from "../src/server/last-request.ts";
const { deleteChatSession } = await import("../src/server/chats.ts");
const { activeCompactionOf, buildPrefixCompactionInstruction, INTERRUPTED_TEXT, newCompactionMarker, newUserMessage, QUESTION_WAITING_TEXT, SUMMARY_HEADINGS, toLlmMessages } = await import("../src/core/index.ts");
const { subscribe } = await import("../src/core/events.ts");
const { persistTurn } = await import("../src/server/turn-service.ts");
import type { LhMessage } from "../src/core/index.ts";
const { piModels, piEngineForSpec } = await import("../src/agent/models.ts");
const { createTeacherAgent } = await import("../src/agent/teacher-agent.ts");
const { QUESTION_TOOLS } = await import("../src/core/pending.ts");
const { WRITING_GUIDANCE } = await import("../src/agent/writing-guidance.ts");

after(() => {
	process.env = originalEnv;
	globalThis.fetch = originalFetch;
	fs.rmSync(directory, { recursive: true, force: true });
});

// ── fixtures ────────────────────────────────────────────────────────────────

const faux = createFauxCore({});
// The capture keeps only the direct Anthropic route. Adaptive thinking keeps a
// replay with reasoning on the cached prefix.
const MODEL: Model<Api> = {
	...faux.getModel(),
	provider: "anthropic",
	api: "anthropic-messages",
	compat: { forceAdaptiveThinking: true },
	id: "chat-model",
	promptCache: { short: 300, long: 3_600 },
	cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
} as Model<Api>;
const MODEL_ID = `${MODEL.provider}:${MODEL.id}`;
const T0 = 1_000_000_000_000;
const SHORT_MS = 300_000;
const TOOLS = [{ name: "quiz", description: "Ask the learner a graded question.", parameters: Type.Object({}) }];
// The fingerprint of the fixture Anthropic key Pi resolves from the
// environment above.
const CREDENTIAL = (await credentialFingerprint("anthropic"))!;
assert.ok(CREDENTIAL, "Pi resolves the fixture key");

const zeroUsage = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
const usage = (input: number, output: number, cacheRead = 0, cacheWrite = 0): Usage => ({ ...zeroUsage(), input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite });
// A reply's usage anchors the context estimate, so a saved reply reports
// enough tokens to keep the chat over every test threshold.
const CACHED = () => usage(10, 20, 0, 500_000);
const big = (text: string) => newUserMessage(`${text}: ${"x".repeat(100 * 1024)}`);
const assistant = (text: string, extra: Partial<AssistantMessage> = {}): LhMessage => ({
	id: `a-${text}`, role: "assistant", content: [{ type: "text", text }], api: MODEL.api, provider: MODEL.provider, model: MODEL.id,
	usage: zeroUsage(), stopReason: "stop", timestamp: 2, ...extra,
}) as LhMessage;
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** A summary with every required section. */
const SUMMARY = SUMMARY_HEADINGS.map((heading, i) => `${heading}\nSection ${i + 1} content.`).join("\n\n");
const withUsage = (message: AssistantMessage, u: Usage): AssistantMessage => ({ ...message, usage: u });

/** A saved chat over any test threshold. The captured request is what the
 * agent sent before the record's last assistant message: the SDK's leading
 * system message, then the projection before that message. Its reply is
 * that message. */
function fixture(label: string, captureOverrides: Partial<LastRequest> = {}, saved?: LhMessage[]) {
	const chat = chatStore.createChat(label);
	const messages = saved ?? [big("u1"), assistant("a1"), big("u2"), assistant("a2"), big("u3"), assistant("final reply")];
	chatStore.saveMessages(chat.id, messages);
	const projection = toLlmMessages(messages);
	const lastAssistant = projection.map((message) => message.role).lastIndexOf("assistant");
	const captured: LastRequest = {
		model: MODEL,
		context: normalizeContext({ systemPrompt: "SYSTEM PROMPT", tools: TOOLS, messages: projection.slice(0, lastAssistant) }),
		options: { sessionId: chat.id, maxTokens: 1_234, identity: { attribution: { name: "Fixture", url: "https://fixture.invalid" } } },
		generation: 0,
		dispatchedAt: T0,
		requestSentAt: T0,
		sentAt: T0,
		credential: CREDENTIAL,
		lifetimeMs: SHORT_MS,
		expiresAt: T0 + SHORT_MS,
		modelId: MODEL_ID,
		retention: "short",
		level: "high",
		reply: projection[lastAssistant] as AssistantMessage,
		...captureOverrides,
	};
	return { chatId: chat.id, messages, projection, lastAssistant, captured };
}

interface Calls { prefix: PrefixSummaryRequest[]; text: string[] }

function depsFor(chatId: string, captured: LastRequest | undefined, overrides: Partial<CompactionDeps> = {}, prefixReply?: () => AssistantMessage) {
	const calls: Calls = { prefix: [], text: [] };
	const deps: CompactionDeps = {
		chatStore,
		engine: { model: MODEL, level: "high" } as never,
		textSummaryEngine: { model: MODEL } as never,
		modelId: MODEL_ID,
		kind: "teach",
		thresholdTokens: 40_000,
		systemPromptTokens: 100,
		prefixSummary: true,
		lastRequest: () => captured,
		now: () => T0 + 60_000,
		summarize: async (prompt) => {
			calls.text.push(prompt);
			return { summary: "TEXT SUMMARY", usage: usage(1_000, 100) };
		},
		summarizePrefix: async (request) => {
			calls.prefix.push(request);
			return prefixReply?.() ?? withUsage(fauxAssistantMessage([fauxText(SUMMARY)]), usage(10, 200, 50_000));
		},
		...overrides,
	};
	return { deps, calls };
}

const stepsOf = (chatId: string) => chatStore.getChat(chatId)!.turns!.at(-1)!.steps.map((step) => [step.inputTokens, step.outputTokens, step.cacheReadTokens]);
const summaryOf = (chatId: string) => activeCompactionOf(chatStore.getChat(chatId)!.messages)!.content;

/** Run one compaction and say which summary path produced the marker. */
async function pathOf(chatId: string, captured: LastRequest | undefined, overrides: Partial<CompactionDeps> = {}) {
	const { deps, calls } = depsFor(chatId, captured, overrides);
	await ensureCompacted(deps, chatId);
	assert.equal(calls.prefix.length + calls.text.length >= 1, true);
	return calls.prefix.length ? "prefix" : "text";
}

/** A stream function whose reply the test ends by hand. */
function handStream() {
	const streams: AssistantMessageEventStream[] = [];
	const seen: Array<SimpleStreamOptions | undefined> = [];
	const fn: StreamFunction = (_model, _context, options) => {
		const stream = createAssistantMessageEventStream();
		streams.push(stream);
		seen.push(options as SimpleStreamOptions | undefined);
		return stream;
	};
	return { fn, streams, seen };
}

/** Dispatch one request through the capture and end it with `reply`. */
async function captureOne(chatId: string, reply: AssistantMessage, state: EngineRequestState = { retention: undefined, level: "high" }, model = MODEL, context = normalizeContext({ messages: [newUserMessage("one")] }), options?: SimpleStreamOptions) {
	const { fn, streams } = handStream();
	const stream = captureRequests(chatId, fn, () => state)(model, context, options);
	streams[0]!.end(reply);
	await stream.result();
	await tick();
	return { stream, context };
}

// ── capture ─────────────────────────────────────────────────────────────────

describe("captureRequests", () => {
	const good = () => withUsage(fauxAssistantMessage("reply"), CACHED());

	it("stores nothing for an unknown cache lifetime or retention none, and deletes the earlier entry", async () => {
		const chatId = "capture-no-lifetime";
		await captureOne(chatId, good());
		assert.ok(lastRequestOf(chatId));
		const { fn, streams } = handStream();
		captureRequests(chatId, fn, () => ({ retention: undefined, level: "high" }))({ ...MODEL, promptCache: undefined }, normalizeContext({ messages: [] }));
		assert.equal(lastRequestOf(chatId), undefined, "unknown lifetime deletes at dispatch");
		streams[0]!.end(good());
		await tick();
		assert.equal(lastRequestOf(chatId), undefined, "and its reply stores nothing");
		await captureOne(chatId, good());
		assert.ok(lastRequestOf(chatId));
		await captureOne(chatId, good(), { retention: "none", level: "high" });
		assert.equal(lastRequestOf(chatId), undefined, "retention none");
	});

	it("stores nothing off the direct Anthropic Messages route, and deletes the earlier entry", async () => {
		assert.equal(cacheReplayRoute(MODEL), true);
		const routes: Array<[string, Partial<Model<Api>>]> = [
			["another API provider", { provider: "openai", api: "openai-responses" }],
			["another provider on the Anthropic Messages API", { provider: "openrouter", api: "anthropic-messages" }],
			["the Anthropic provider on another API", { api: "openai-completions" }],
			["the ChatGPT subscription", { provider: "chatgpt", api: "openai-codex-responses" }],
			["a native subscription serving Claude", { provider: "github-copilot-subscription", api: "anthropic-messages" }],
			["the Claude Code CLI", { provider: "claude-code" }],
		];
		for (const [label, route] of routes) {
			const chatId = `capture-route-${label}`;
			const model = { ...MODEL, ...route } as Model<Api>;
			assert.equal(cacheReplayRoute(model), false, label);
			await captureOne(chatId, good());
			assert.ok(lastRequestOf(chatId), label);
			await captureOne(chatId, good(), undefined, model);
			assert.equal(lastRequestOf(chatId), undefined, label);
		}
	});

	it("a refresh moves a published entry's last send time and expiry forward by the same lifetime, and keeps the request's send time", async () => {
		const chatId = "capture-refresh";
		assert.equal(refreshLastRequest(chatId, 1, T0), false);
		assert.equal(lastRequestOf(chatId), undefined, "no entry: no effect");
		const { fn, streams } = handStream();
		captureRequests(chatId, fn, () => ({ retention: undefined, level: "high" }))(MODEL, normalizeContext({ messages: [] }));
		const pendingAt = performance.now() + 60_000;
		const pendingGeneration = (globalThis as { __lhLastRequestGeneration?: number }).__lhLastRequestGeneration!;
		assert.equal(refreshLastRequest(chatId, pendingGeneration, pendingAt), false);
		streams[0]!.end(good());
		await tick();
		const published = lastRequestOf(chatId)!;
		assert.notEqual(published.sentAt, pendingAt, "a pending entry is not moved");
		assert.equal(published.requestSentAt, published.sentAt);
		const later = published.sentAt + 200_000;
		assert.equal(refreshLastRequest(chatId, published.generation + 1, later, T0), false, "another generation is not moved");
		assert.equal(lastRequestOf(chatId)!.sentAt, published.sentAt);
		assert.equal(refreshLastRequest(chatId, published.generation, later, T0), true);
		const moved = lastRequestOf(chatId, later)!;
		assert.equal(moved.sentAt, later);
		assert.equal(moved.requestSentAt, published.requestSentAt, "the conversation request's send time stays");
		assert.equal(moved.generation, published.generation);
		assert.equal(moved.dispatchedAt, T0, "the wall clock send time moves");
		assert.equal(moved.expiresAt, later + SHORT_MS);
		assert.equal(moved.reply, published.reply);
		assert.equal(moved.context, published.context);
	});

	it("each capture takes a higher generation, and a clear with another generation keeps the entry", async () => {
		const chatId = "capture-generation";
		await captureOne(chatId, good());
		const first = lastRequestOf(chatId)!;
		await captureOne(chatId, good());
		const second = lastRequestOf(chatId)!;
		assert.ok(second.generation > first.generation);
		clearLastRequest(chatId, first.generation);
		assert.ok(lastRequestOf(chatId), "an older generation does not clear the newer capture");
		clearLastRequest(chatId, second.generation);
		assert.equal(lastRequestOf(chatId), undefined);
	});

	it("stores the fingerprint of the credential Pi resolves, and publishes nothing when none resolves", async () => {
		const chatId = "capture-credential";
		await captureOne(chatId, good());
		assert.equal(lastRequestOf(chatId)!.credential, CREDENTIAL);
		assert.equal(CREDENTIAL.length, 64, "a SHA-256 hex digest");
		assert.ok(!JSON.stringify(lastRequestOf(chatId)).includes("fixture\""), "the key itself is not kept");
		try {
			process.env.ANTHROPIC_API_KEY = "another";
			assert.notEqual(await credentialFingerprint("anthropic"), CREDENTIAL);
			delete process.env.ANTHROPIC_API_KEY;
			assert.equal(await credentialFingerprint("anthropic"), undefined);
			await captureOne(chatId, good());
			assert.equal(lastRequestOf(chatId), undefined, "no credential: nothing published");
		} finally {
			process.env.ANTHROPIC_API_KEY = "fixture";
		}
	});

	it("gives the same fingerprint whatever the key order of the headers and configuration values", async () => {
		const id = "fingerprint-order-fixture";
		let resolved = { auth: { apiKey: "k", headers: { "x-a": "1", "x-b": "2" }, baseUrl: "https://h" }, env: { A_VALUE: "1", B_VALUE: "2" } };
		piModels().setProvider(createProvider({ id, models: [{ ...MODEL, provider: id }], auth: { apiKey: { name: "fixture", resolve: async () => resolved } }, api: { stream: faux.streamSimple, streamSimple: faux.streamSimple } }));
		try {
			const first = await credentialFingerprint(id);
			assert.ok(first);
			resolved = { auth: { baseUrl: "https://h", headers: { "x-b": "2", "x-a": "1" }, apiKey: "k" }, env: { B_VALUE: "2", A_VALUE: "1" } };
			assert.equal(await credentialFingerprint(id), first, "reordered keys");
			resolved = { auth: { apiKey: "k", headers: { "x-a": "1", "x-b": "3" }, baseUrl: "https://h" }, env: { A_VALUE: "1", B_VALUE: "2" } };
			assert.notEqual(await credentialFingerprint(id), first, "a changed header value");
		} finally {
			piModels().deleteProvider(id);
		}
	});

	it("a pending request is not readable; a finished reply with cache tokens publishes it", async () => {
		const chatId = "capture-publish";
		const { fn, streams, seen } = handStream();
		const context = normalizeContext({ messages: [newUserMessage("one")] });
		const options = { sessionId: "s" };
		const before = Date.now();
		const returned = captureRequests(chatId, fn, () => ({ retention: "long", level: "medium" }))(MODEL, context, options);
		assert.equal(returned, streams[0], "the agent receives the stream as returned");
		assert.equal(seen[0], options, "and the stream function receives the options unchanged");
		assert.equal(lastRequestOf(chatId), undefined, "pending");
		const reply = good();
		streams[0]!.end(reply);
		assert.equal(await returned.result(), reply);
		await tick();
		const published = lastRequestOf(chatId)!;
		assert.equal(published.model, MODEL);
		assert.equal(published.context, context);
		assert.deepEqual(published.options, options);
		assert.equal(published.modelId, MODEL_ID);
		assert.equal(published.retention, "long");
		assert.equal(published.level, "medium");
		assert.equal(published.reply, reply);
		assert.ok(published.dispatchedAt >= before && published.dispatchedAt <= Date.now(), "dispatchedAt is wall clock time");
		assert.ok(published.sentAt <= performance.now(), "sentAt is monotonic clock time");
		assert.equal(published.expiresAt, published.sentAt + 3_600_000);
		await captureOne(chatId, good());
		assert.equal(lastRequestOf(chatId)!.expiresAt - lastRequestOf(chatId)!.sentAt, SHORT_MS, "Pi's default retention is short");
		assert.equal(lastRequestOf(chatId)!.retention, "short", "stored resolved");
		clearLastRequest(chatId);
		assert.equal(lastRequestOf(chatId), undefined);
	});

	for (const [label, reply] of [
		["an error reply", () => withUsage(fauxAssistantMessage("x", { stopReason: "error" }), CACHED())],
		["an aborted reply", () => withUsage(fauxAssistantMessage("x", { stopReason: "aborted" }), CACHED())],
		["a reply without cache tokens", () => withUsage(fauxAssistantMessage("x"), usage(1_000, 20))],
	] as const) {
		it(`${label} deletes the entry`, async () => {
			const chatId = `capture-${label}`;
			await captureOne(chatId, good());
			assert.ok(lastRequestOf(chatId));
			await captureOne(chatId, reply());
			assert.equal(lastRequestOf(chatId), undefined);
		});
	}

	it("a stream whose result rejects deletes the entry", async () => {
		const chatId = "capture-rejects";
		const failing = (() => ({ result: () => Promise.reject(new Error("offline fixture")) })) as unknown as StreamFunction;
		captureRequests(chatId, failing, () => ({ retention: undefined, level: "high" }))(MODEL, normalizeContext({ messages: [] }));
		await tick();
		assert.equal(lastRequestOf(chatId), undefined);
	});

	it("a newer dispatch hides the older entry at once, and the older reply cannot publish", async () => {
		const chatId = "capture-newer";
		await captureOne(chatId, good());
		assert.ok(lastRequestOf(chatId));
		const { fn, streams } = handStream();
		const capture = captureRequests(chatId, fn, () => ({ retention: undefined, level: "high" }));
		const first = normalizeContext({ messages: [newUserMessage("first")] });
		const second = normalizeContext({ messages: [newUserMessage("second")] });
		capture(MODEL, first);
		assert.equal(lastRequestOf(chatId), undefined, "the published entry is hidden while a newer request is in flight");
		capture(MODEL, second);
		streams[0]!.end(good());
		await tick();
		assert.equal(lastRequestOf(chatId), undefined, "the older reply does not publish");
		streams[1]!.end(good());
		await tick();
		assert.equal(lastRequestOf(chatId)!.context, second);
	});

	it("an expired entry is deleted on read", async () => {
		const chatId = "capture-expiry";
		await captureOne(chatId, good());
		const { expiresAt, sentAt } = lastRequestOf(chatId)!;
		assert.ok(lastRequestOf(chatId, expiresAt - 1));
		assert.equal(lastRequestOf(chatId, expiresAt), undefined);
		assert.equal(lastRequestOf(chatId, sentAt), undefined, "deleted, not only hidden");
	});

	it("measures the lifetime on the monotonic clock, so a backwards wall clock does not extend it", async (t) => {
		const chatId = "capture-wall-clock";
		let mono = 5_000;
		const { fn, streams } = handStream();
		captureRequests(chatId, fn, () => ({ retention: undefined, level: "high" }), () => mono)(MODEL, normalizeContext({ messages: [] }));
		streams[0]!.end(good());
		await tick();
		const entry = lastRequestOf(chatId, mono)!;
		assert.equal(entry.sentAt, 5_000);
		assert.equal(entry.expiresAt, 5_000 + SHORT_MS);
		let wall = Date.now() - 3_600_000;
		t.mock.method(Date, "now", () => wall);
		mono += SHORT_MS;
		assert.equal(lastRequestOf(chatId, mono), undefined, "expired by the monotonic clock");
		// The service's default clock is the same monotonic clock: a capture
		// whose lifetime ended on it stays ineligible with the wall clock at 0.
		const sentAt = performance.now() - SHORT_MS - 1;
		const f = fixture("wall clock backwards", { sentAt, expiresAt: sentAt + SHORT_MS });
		const { deps, calls } = depsFor(f.chatId, f.captured, { now: undefined });
		wall = 0;
		await ensureCompacted(deps, f.chatId);
		assert.equal(calls.prefix.length, 0);
		assert.equal(calls.text.length, 1);
	});

	it("a dispatch that throws synchronously leaves nothing readable", async () => {
		const chatId = "capture-sync-throw";
		await captureOne(chatId, good());
		assert.ok(lastRequestOf(chatId));
		const throwing: StreamFunction = () => { throw new Error("offline fixture"); };
		assert.throws(() => captureRequests(chatId, throwing, () => ({ retention: undefined, level: "high" }))(MODEL, normalizeContext({ messages: [] })), /offline fixture/);
		assert.equal(lastRequestOf(chatId), undefined);
	});

	it("publishes only when fresh input is at most 10% of the prompt", async () => {
		for (const [label, reply, published] of [
			["10% fresh input", usage(100, 20, 900), true],
			["just over 10%", usage(101, 20, 900), false],
			["all fresh input with a small cache write", usage(10_000, 20, 0, 10), false],
		] as const) {
			const chatId = `capture-fresh ${label}`;
			await captureOne(chatId, withUsage(fauxAssistantMessage("reply"), reply));
			assert.equal(!!lastRequestOf(chatId), published, label);
		}
	});

	it("publishes only when the requested model served the reply", async () => {
		const chatId = "capture-response-model";
		await captureOne(chatId, { ...good(), responseModel: MODEL.id });
		assert.ok(lastRequestOf(chatId), "the same model");
		await captureOne(chatId, { ...good(), responseModel: "fallback-model" });
		assert.equal(lastRequestOf(chatId), undefined, "a fallback model");
	});

	it("resolves an unset retention as Pi does, from PI_CACHE_RETENTION", async () => {
		const chatId = "capture-env-retention";
		try {
			process.env.PI_CACHE_RETENTION = "long";
			await captureOne(chatId, good());
			assert.equal(lastRequestOf(chatId)!.retention, "long");
			assert.equal(lastRequestOf(chatId)!.expiresAt - lastRequestOf(chatId)!.sentAt, 3_600_000);
			process.env.PI_CACHE_RETENTION = "short";
			await captureOne(chatId, good());
			assert.equal(lastRequestOf(chatId)!.retention, "short");
		} finally {
			delete process.env.PI_CACHE_RETENTION;
		}
	});

	it("every dispatch deletes the expired entries of every chat", async () => {
		const stored = () => (globalThis as { __lhLastRequest?: Map<string, unknown> }).__lhLastRequest!;
		// Expiry timers that never fire, so only the sweep can delete the entry.
		const idle = { setTimer: () => ({}), clearTimer: () => {} };
		const { fn, streams } = handStream();
		captureRequests("capture-sweep-old", fn, () => ({ retention: undefined, level: "high" }), undefined, idle)({ ...MODEL, promptCache: { short: 0.001 } } as Model<Api>, normalizeContext({ messages: [] }));
		streams[0]!.end(good());
		await tick();
		await new Promise((resolve) => setTimeout(resolve, 5));
		assert.ok(stored().has("capture-sweep-old"), "nothing has read it yet");
		await captureOne("capture-sweep-new", good());
		assert.equal(stored().has("capture-sweep-old"), false);
		assert.ok(stored().has("capture-sweep-new"));
	});

	/** Expiry timers that run only when the test fires them, and a clock. */
	function expiryClock(start: number) {
		const timers: Array<{ run: () => void; at: number; cleared: boolean; fired: boolean }> = [];
		const clock = { t: start };
		const now = () => clock.t;
		const expiry = {
			setTimer: (run: () => void, delayMs: number) => {
				const timer = { run, at: clock.t + delayMs, cleared: false, fired: false };
				timers.push(timer);
				return timer;
			},
			clearTimer: (timer: unknown) => { (timer as { cleared: boolean }).cleared = true; },
		};
		const live = () => timers.filter((timer) => !timer.cleared && !timer.fired);
		/** Move the clock to `at` and run every live timer due by then. */
		const advance = (at: number) => {
			clock.t = at;
			for (const timer of live().filter((candidate) => candidate.at <= at)) {
				timer.fired = true;
				timer.run();
			}
		};
		return { clock, now, expiry, timers, live, advance };
	}
	const storedEntries = () => (globalThis as { __lhLastRequest?: Map<string, unknown> }).__lhLastRequest!;

	it("an entry leaves the map when its cache expires, pending or published, with no later request", async () => {
		const time = expiryClock(1_000);
		const { fn, streams } = handStream();
		const capture = captureRequests("capture-expiry-timer", fn, () => ({ retention: undefined, level: "high" }), time.now, time.expiry);
		capture(MODEL, normalizeContext({ messages: [] }));
		streams[0]!.end(good());
		await tick();
		assert.ok(lastRequestOf("capture-expiry-timer", time.clock.t), "published");
		assert.equal(time.live().length, 1);
		assert.equal(time.live()[0]!.at, 1_000 + SHORT_MS, "due at the expiry");
		time.advance(1_000 + SHORT_MS);
		assert.equal(storedEntries().has("capture-expiry-timer"), false, "removed without a read or a dispatch");

		const pending = expiryClock(5_000);
		captureRequests("capture-expiry-pending", handStream().fn, () => ({ retention: undefined, level: "high" }), pending.now, pending.expiry)(MODEL, normalizeContext({ messages: [] }));
		assert.ok(storedEntries().has("capture-expiry-pending"), "the pending entry is stored");
		pending.advance(5_000 + SHORT_MS);
		assert.equal(storedEntries().has("capture-expiry-pending"), false, "a reply that never arrives leaves nothing behind");
	});

	it("a timer that fires early is set again; a refresh moves it; a newer request or a clear cancels it", async () => {
		const time = expiryClock(0);
		const { fn, streams } = handStream();
		const capture = captureRequests("capture-expiry-moves", fn, () => ({ retention: undefined, level: "high" }), time.now, time.expiry);
		capture(MODEL, normalizeContext({ messages: [] }));
		streams[0]!.end(good());
		await tick();
		const first = time.live()[0]!;
		// The timer runs while the capture's clock still reads before the expiry.
		first.fired = true;
		first.run();
		assert.ok(storedEntries().has("capture-expiry-moves"), "early: kept");
		assert.equal(time.live().length, 1, "and set again");
		assert.equal(time.live()[0]!.at, SHORT_MS);

		const { generation } = lastRequestOf("capture-expiry-moves", 0)!;
		time.clock.t = 200_000;
		assert.ok(refreshLastRequest("capture-expiry-moves", generation, 200_000));
		assert.equal(time.live().length, 1, "the earlier timer is cleared");
		assert.equal(time.live()[0]!.at, 200_000 + SHORT_MS, "the removal moves with the refresh");
		time.advance(SHORT_MS);
		assert.ok(lastRequestOf("capture-expiry-moves", SHORT_MS), "still alive at the old expiry");
		time.advance(200_000 + SHORT_MS);
		assert.equal(storedEntries().has("capture-expiry-moves"), false);

		capture(MODEL, normalizeContext({ messages: [] }));
		const replaced = time.live()[0]!;
		capture(MODEL, normalizeContext({ messages: [] }));
		assert.equal(replaced.cleared, true, "a newer request clears the replaced entry's timer");
		assert.equal(time.live().length, 1);
		clearLastRequest("capture-expiry-moves");
		assert.equal(time.live().length, 0, "a clear cancels it");
	});

	it("deleting the session clears its capture", async () => {
		const chat = chatStore.createChat("capture-delete");
		await captureOne(chat.id, good());
		assert.ok(lastRequestOf(chat.id));
		const outcome = await deleteChatSession(chat.id, "preserve-graph");
		assert.equal(outcome.ok, true);
		assert.equal(lastRequestOf(chat.id), undefined);
	});

	it("keeps the replayable options as structured clones and drops the request's callbacks", async () => {
		const chatId = "capture-options";
		const kept = {
			sessionId: "s",
			transport: "sse",
			identity: { attribution: { name: "Fixture", url: "https://fixture.invalid" } },
			maxTokens: 1_000,
			temperature: 0.5,
		} as const;
		const options = {
			...kept,
			signal: new AbortController().signal,
			apiKey: "secret",
			onPayload: () => undefined,
			onResponse: () => undefined,
			onProviderStreamEvent: () => undefined,
			getApiKey: async () => "secret",
			convertToLlm: toLlmMessages,
			finishTurn: () => undefined,
			model: MODEL,
			reasoning: "high",
			cacheRetention: "long",
			maxRetryDelayMs: 1,
			maxRetries: 1,
			timeoutMs: 1,
			env: { PI_CACHE_RETENTION: "long" },
			fetch: globalThis.fetch,
			deferred: true,
		} as unknown as SimpleStreamOptions;
		await captureOne(chatId, good(), undefined, MODEL, undefined, options);
		const stored = lastRequestOf(chatId)!.options!;
		assert.deepEqual(stored, kept);
		assert.notEqual(stored.identity, kept.identity, "a structured clone, not the caller's object");
		await captureOne(chatId, good(), undefined, MODEL, undefined, { apiKey: "secret" } as SimpleStreamOptions);
		assert.equal(lastRequestOf(chatId)!.options, undefined, "no replayable option");
		await captureOne(chatId, good(), undefined, MODEL, undefined, { identity: (() => 1) as never });
		assert.equal(lastRequestOf(chatId), undefined, "a kept value that cannot be cloned stores no entry");
	});

	for (const [key, value] of [
		["headers", { "x-fixture": "1" }],
		["metadata", { user_id: "u" }],
		["toolChoice", "auto"],
		["samplingParams", { top_p: 0.9 }],
		["thinkingBudgets", { high: 8_000 }],
		["disableContinuation", true],
	] as const) {
		it(`a request that carries ${key} stores no entry`, async () => {
			const chatId = `capture-ineligible ${key}`;
			await captureOne(chatId, good(), undefined, MODEL, undefined, { sessionId: "s" });
			assert.ok(lastRequestOf(chatId));
			await captureOne(chatId, good(), undefined, MODEL, undefined, { sessionId: "s", [key]: value } as SimpleStreamOptions);
			assert.equal(lastRequestOf(chatId), undefined);
		});
	}
});

// ── eligibility ─────────────────────────────────────────────────────────────

describe("compaction summary path eligibility", () => {
	it("a warm capture that matches the record uses the prefix path", async () => {
		const { chatId, captured } = fixture("warm");
		const { deps, calls } = depsFor(chatId, captured);
		await ensureCompacted(deps, chatId);
		assert.equal(calls.prefix.length, 1);
		assert.equal(calls.text.length, 0);
		assert.ok(summaryOf(chatId).endsWith(SUMMARY));
	});

	it("1. no published capture, or one from another model, uses the text path", async () => {
		let f = fixture("1 missing");
		assert.equal(await pathOf(f.chatId, undefined), "text");
		f = fixture("1 no dependency");
		assert.equal(await pathOf(f.chatId, f.captured, { lastRequest: undefined }), "text");
		f = fixture("1 model");
		assert.equal(await pathOf(f.chatId, { ...f.captured, modelId: "anthropic:other-model" }), "text");
	});

	it("2. a retention change in either direction uses the text path", async () => {
		const cases: Array<[CacheRetention, CacheRetention | undefined, "prefix" | "text"]> = [
			["long", "long", "prefix"],
			["short", "long", "text"],
			["long", "short", "text"],
			["short", "none", "text"],
			// An unset setting resolves as Pi resolves it: short by default.
			["short", undefined, "prefix"],
			["long", undefined, "text"],
		];
		for (const [captured, now, expected] of cases) {
			const f = fixture(`2 ${captured} to ${now}`, { retention: captured, expiresAt: T0 + 3_600_000 });
			assert.equal(await pathOf(f.chatId, f.captured, { cacheRetention: () => now }), expected, `${captured} to ${now}`);
		}
		// A conversation request sent with retention none leaves no capture,
		// so switching to short before compaction finds nothing to replay.
		const f = fixture("2 none to short");
		await captureOne(f.chatId, withUsage(f.captured.reply, CACHED()), { retention: "none", level: "high" });
		assert.equal(await pathOf(f.chatId, undefined, { lastRequest: () => lastRequestOf(f.chatId), now: undefined, cacheRetention: () => "short" }), "text");
	});

	it("2. with the setting unset, a PI_CACHE_RETENTION change between capture and compaction uses the text path", async () => {
		try {
			const f = fixture("2 env unchanged");
			await captureOne(f.chatId, withUsage(f.captured.reply, CACHED()), { retention: undefined, level: "high" }, MODEL, f.captured.context);
			assert.equal(lastRequestOf(f.chatId)!.retention, "short");
			assert.equal(await pathOf(f.chatId, undefined, { lastRequest: () => lastRequestOf(f.chatId), now: undefined, cacheRetention: () => undefined }), "prefix");
			const g = fixture("2 env changed");
			await captureOne(g.chatId, withUsage(g.captured.reply, CACHED()), { retention: undefined, level: "high" }, MODEL, g.captured.context);
			process.env.PI_CACHE_RETENTION = "long";
			assert.equal(await pathOf(g.chatId, undefined, { lastRequest: () => lastRequestOf(g.chatId), now: undefined, cacheRetention: () => undefined }), "text");
			const h = fixture("2 env long at both");
			await captureOne(h.chatId, withUsage(h.captured.reply, CACHED()), { retention: undefined, level: "high" }, MODEL, h.captured.context);
			assert.equal(lastRequestOf(h.chatId)!.retention, "long");
			assert.equal(await pathOf(h.chatId, undefined, { lastRequest: () => lastRequestOf(h.chatId), now: undefined, cacheRetention: () => undefined }), "prefix");
		} finally {
			delete process.env.PI_CACHE_RETENTION;
		}
	});

	it("3. a thinking level change uses the text path", async () => {
		for (const level of ["low", "off", undefined] as const) {
			const f = fixture(`3 ${level}`);
			assert.equal(await pathOf(f.chatId, f.captured, { engine: { model: MODEL, level } as never }), "text", String(level));
		}
	});

	it("4. a thinking model whose replay Pi cannot keep cached uses the text path", async () => {
		// Budget-based Anthropic thinking: Pi derives the budget from max tokens.
		const budgetModel = { ...MODEL, compat: undefined } as Model<Api>;
		let f = fixture("4 budget thinking", { model: budgetModel });
		assert.equal(await pathOf(f.chatId, f.captured, { engine: { model: budgetModel, level: "high" } as never }), "text");
		// The engine sends no reasoning when the level is off.
		f = fixture("4 thinking off", { model: budgetModel, level: "off" });
		assert.equal(await pathOf(f.chatId, f.captured, { engine: { model: budgetModel, level: "off" } as never }), "prefix");
		const adaptive = { ...budgetModel, compat: { forceAdaptiveThinking: true } } as Model<Api>;
		f = fixture("4 adaptive thinking", { model: adaptive });
		assert.equal(await pathOf(f.chatId, f.captured, { engine: { model: adaptive, level: "high" } as never }), "prefix");
	});

	it("5. the cache lifetime must have more than ten seconds left", async () => {
		for (const [now, expected] of [[T0 + SHORT_MS - 10_001, "prefix"], [T0 + SHORT_MS - 10_000, "text"], [T0 + SHORT_MS + 1, "text"]] as const) {
			const f = fixture(`5 ${now}`);
			assert.equal(await pathOf(f.chatId, f.captured, { now: () => now }), expected, String(now - T0));
		}
	});

	it("6. a model without prices uses the text path", async () => {
		const f = fixture("6 prices");
		assert.equal(await pathOf(f.chatId, { ...f.captured, model: { ...MODEL, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } }), "text");
	});

	it("7. a last assistant message that is not the captured reply uses the text path", async () => {
		const reply = toLlmMessages([assistant("final reply")])[0] as AssistantMessage;
		const head = () => [big("u1"), assistant("a1"), big("u2"), assistant("a2"), big("u3")];
		const thinking = (signature: string, id = "call-1") => assistant("t", {
			content: [{ type: "thinking", thinking: "plan", thinkingSignature: signature }, { type: "text", text: "Here." }, { type: "toolCall", id, name: "quiz", arguments: {} }],
			stopReason: "toolUse",
		});
		const toolResult = (id = "call-1") => ({ id: `r-${id}`, role: "toolResult", toolCallId: id, toolName: "quiz", content: [{ type: "text", text: "Posed." }], isError: false, timestamp: 3 }) as LhMessage;
		const signed = toLlmMessages([thinking("sig-1")])[0] as AssistantMessage;
		const cases: Array<[string, LhMessage[], AssistantMessage]> = [
			["a locally failed request saved as the last assistant", [...head(), assistant("offline", { stopReason: "error", errorMessage: "fetch failed" })], reply],
			["another timestamp", [...head(), assistant("final reply", { timestamp: 99 })], reply],
			["another response id", [...head(), assistant("final reply", { responseId: "resp-2" })], { ...reply, responseId: "resp-1" }],
			["another stop reason", [...head(), assistant("final reply", { stopReason: "length" })], reply],
			["another thinking signature", [...head(), thinking("sig-2"), toolResult()], signed],
			["another tool call id", [...head(), thinking("sig-1", "call-2"), toolResult("call-2")], signed],
		];
		for (const [label, saved, captured] of cases) {
			const f = fixture(`7 ${label}`, { reply: captured }, saved);
			assert.equal(await pathOf(f.chatId, f.captured), "text", label);
		}
		const f = fixture("7 same reply", { reply: signed }, [...head(), thinking("sig-1"), toolResult()]);
		assert.equal(await pathOf(f.chatId, f.captured), "prefix", "the same reply after a JSON round trip");
	});

	it("8. captured messages must equal the projection before the reply, not only by role", async () => {
		const image = { type: "image", data: "AAAA", mimeType: "image/png" } as const;
		const saved = () => [
			big("u1"),
			assistant("a1", { content: [{ type: "thinking", thinking: "plan", thinkingSignature: "sig-1" }, { type: "toolCall", id: "call-1", name: "quiz", arguments: {} }], stopReason: "toolUse" }),
			{ id: "r1", role: "toolResult", toolCallId: "call-1", toolName: "quiz", content: [{ type: "text", text: "Posed." }, image], isError: false, timestamp: 3 } as LhMessage,
			big("u2"), assistant("final reply"),
		];
		type Edit = (messages: Message[]) => Message[];
		const edit = (index: number, change: (message: Record<string, unknown>) => Record<string, unknown>): Edit => (messages) =>
			messages.map((message, i) => (i === index ? change(structuredClone(message) as never) as unknown as Message : message));
		const cases: Array<[string, Edit]> = [
			["user text", edit(3, (m) => ({ ...m, content: [{ type: "text", text: "changed" }] }))],
			["image data", edit(2, (m) => ({ ...m, content: [(m.content as unknown[])[0], { ...image, data: "BBBB" }] }))],
			["tool call id", edit(1, (m) => ({ ...m, content: [(m.content as unknown[])[0], { type: "toolCall", id: "call-9", name: "quiz", arguments: {} }] }))],
			["thinking signature", edit(1, (m) => ({ ...m, content: [{ type: "thinking", thinking: "plan", thinkingSignature: "sig-9" }, (m.content as unknown[])[1]] }))],
			["tool result id", edit(2, (m) => ({ ...m, toolCallId: "call-9" }))],
			["one message short", (messages) => messages.slice(0, -1)],
			["one message long", (messages) => [...messages, messages.at(-1)!]],
			["roles swapped", (messages) => [messages[1]!, messages[0]!, ...messages.slice(2)]],
		];
		for (const [label, change] of cases) {
			const f = fixture(`8 ${label}`, {}, saved());
			const context = normalizeContext({ systemPrompt: "SYSTEM PROMPT", messages: change(f.projection.slice(0, f.lastAssistant)) });
			assert.equal(await pathOf(f.chatId, { ...f.captured, context }), "text", label);
		}
		const f = fixture("8 unchanged", {}, saved());
		assert.equal(await pathOf(f.chatId, f.captured), "prefix");
		const g = fixture("8 no system message");
		assert.equal(await pathOf(g.chatId, { ...g.captured, context: normalizeContext({ messages: g.projection.slice(0, g.lastAssistant) }) }), "prefix");
	});

	it(`9. more than ${PREFIX_SUFFIX_BLOCK_LIMIT} content blocks after the captured request use the text path`, async () => {
		assert.equal(PREFIX_SUFFIX_BLOCK_LIMIT, 12);
		const blocks = (count: number) => Array.from({ length: count }, (_, i) => ({ type: "text" as const, text: `block ${i}` }));
		const head = () => [big("u1"), assistant("a1"), big("u2"), assistant("a2"), big("u3")];
		// The reply's blocks plus one for the instruction.
		let f = fixture("9 at the limit", {}, [...head(), assistant("r", { content: blocks(11) })]);
		assert.equal(await pathOf(f.chatId, f.captured), "prefix");
		f = fixture("9 over the limit", {}, [...head(), assistant("r", { content: blocks(12) })]);
		assert.equal(await pathOf(f.chatId, f.captured), "text");
		// Messages after the reply count too.
		const call = assistant("q", { content: [{ type: "toolCall", id: "call-1", name: "quiz", arguments: {} }], stopReason: "toolUse" });
		const result = { id: "r1", role: "toolResult", toolCallId: "call-1", toolName: "quiz", content: blocks(11), isError: false, timestamp: 3 } as LhMessage;
		f = fixture("9 tool result tail", {}, [...head(), call, result]);
		assert.equal(await pathOf(f.chatId, f.captured), "text");
	});

	it("9. a tool result counts its wrapper, its blocks and its images again", async () => {
		const image = { type: "image", data: "AAAA", mimeType: "image/png" } as const;
		// The captured request already holds an image, so only the count decides.
		const head = () => [big("u1"), assistant("a1"), big("u2"), assistant("a2"), newUserMessage(`look: ${"x".repeat(100 * 1024)}`, [image])];
		const calls = (count: number) => assistant("q", {
			content: Array.from({ length: count }, (_, i) => ({ type: "toolCall" as const, id: `call-${i}`, name: "fixture_tool", arguments: {} })),
			stopReason: "toolUse",
		});
		const imageResult = (i: number) => ({ id: `r${i}`, role: "toolResult", toolCallId: `call-${i}`, toolName: "fixture_tool", content: [image], isError: false, timestamp: 3 }) as LhMessage;
		// Two calls (2) plus two image results (3 each) plus the instruction (1).
		let f = fixture("9 two image results", {}, [...head(), calls(2), imageResult(0), imageResult(1)]);
		assert.equal(await pathOf(f.chatId, f.captured), "prefix");
		// Five calls (5) plus five image results (15) plus the instruction (1).
		f = fixture("9 five image results", {}, [...head(), calls(5), ...[0, 1, 2, 3, 4].map(imageResult)]);
		assert.equal(await pathOf(f.chatId, f.captured), "text");
	});

	it("10. a suffix that adds the request's first image block uses the text path", async () => {
		const image = { type: "image", data: "AAAA", mimeType: "image/png" } as const;
		const call = assistant("q", { content: [{ type: "toolCall", id: "call-1", name: "fixture_tool", arguments: {} }], stopReason: "toolUse" });
		const result = { id: "r1", role: "toolResult", toolCallId: "call-1", toolName: "fixture_tool", content: [{ type: "text", text: "Drawn." }, image], isError: false, timestamp: 3 } as LhMessage;
		let f = fixture("10 first image in a tool result", {}, [big("u1"), assistant("a1"), big("u2"), assistant("a2"), big("u3"), call, result]);
		assert.equal(await pathOf(f.chatId, f.captured), "text");
		f = fixture("10 earlier image", {}, [big("u1"), assistant("a1"), big("u2"), assistant("a2"), newUserMessage(`look: ${"x".repeat(100 * 1024)}`, [image]), call, result]);
		assert.equal(await pathOf(f.chatId, f.captured), "prefix", "the captured request already holds an image");
		f = fixture("10 earlier image, none after", {}, [big("u1"), assistant("a1"), big("u2"), assistant("a2"), newUserMessage(`look: ${"x".repeat(100 * 1024)}`, [image]), assistant("final reply")]);
		assert.equal(await pathOf(f.chatId, f.captured), "prefix");
	});
});

// ── the prefix request ──────────────────────────────────────────────────────

describe("the prefix summary request", () => {
	it("keeps the captured system prompt, tools and messages, appends the tail and ends with the instruction", async () => {
		const { chatId, captured, projection } = fixture("request shape");
		const { deps, calls } = depsFor(chatId, captured);
		await ensureCompacted(deps, chatId);
		const [request] = calls.prefix;
		assert.ok(request);
		assert.equal(request.model, captured.model);
		const sent = request.context.messages;
		const original = captured.context.messages;
		assert.equal(sent[0]!.role, "system");
		original.forEach((message, i) => assert.equal(sent[i], message, "the captured messages are reused as sent"));
		assert.deepEqual(sent.slice(original.length, -1), projection.slice(-1), "the reply to the captured request follows it");
		const instruction = sent.at(-1)! as Message & { role: "user" };
		assert.equal(instruction.role, "user");
		assert.deepEqual(instruction.content, [{ type: "text", text: buildPrefixCompactionInstruction({ planTreeText: null, kind: "teach" }) }]);
		assert.equal(request.options, captured.options, "the captured replay options are sent as they are");
	});

	it("the tail after the captured request includes tool results the projection adds", async () => {
		const call = { type: "toolCall", id: "call-1", name: "quiz", arguments: {} } as const;
		const f = fixture("tool tail", { options: undefined }, [big("u1"), assistant("a1"), big("u2"), assistant("q", { content: [call], stopReason: "toolUse" }),
			{ id: "r1", role: "toolResult", toolCallId: "call-1", toolName: "quiz", content: [{ type: "text", text: "Question posed." }], isError: false, timestamp: 3 } as LhMessage]);
		const { deps, calls } = depsFor(f.chatId, f.captured);
		await ensureCompacted(deps, f.chatId);
		const sent = calls.prefix[0]!.context.messages;
		assert.deepEqual(sent.map((message) => message.role), ["system", "user", "assistant", "user", "assistant", "toolResult", "user"]);
		assert.equal(calls.prefix[0]!.options, undefined);
	});
});

// ── one attempt per capture ─────────────────────────────────────────────────

describe("one prefix attempt per capture", () => {
	/** A chat whose last request went through the real capture. */
	async function live(label: string) {
		const f = fixture(label, {}, [big("u1"), assistant("a1"), big("u2"), assistant("a2"), big("u3"), assistant("final reply", { usage: CACHED() })]);
		await captureOne(f.chatId, f.captured.reply, { retention: undefined, level: "high" }, MODEL, f.captured.context);
		assert.ok(lastRequestOf(f.chatId));
		return f;
	}
	const liveDeps = (chatId: string): Partial<CompactionDeps> => ({ lastRequest: () => lastRequestOf(chatId), now: undefined });

	it("a prefix attempt that fails clears the capture before the text fallback", async () => {
		const f = await live("consume failed");
		let visible: LastRequest | undefined = {} as never;
		const { deps, calls } = depsFor(f.chatId, undefined, {
			...liveDeps(f.chatId),
			summarizePrefix: async () => {
				visible = lastRequestOf(f.chatId);
				throw new Error("offline fixture");
			},
		});
		await ensureCompacted(deps, f.chatId);
		assert.equal(visible, undefined, "cleared as the request is sent");
		assert.equal(calls.text.length, 1);
		assert.ok(summaryOf(f.chatId).endsWith("TEXT SUMMARY"));
		assert.equal(lastRequestOf(f.chatId), undefined);
	});

	it("with no marker saved the capture is still spent", async () => {
		const f = await live("consume no marker");
		const { deps, calls } = depsFor(f.chatId, undefined, {
			...liveDeps(f.chatId),
			summarize: async () => ({ summary: "   ", usage: usage(1_000, 100) }),
		}, () => withUsage(fauxAssistantMessage("Let's keep going!"), usage(10, 20, 5_000)));
		await ensureCompacted(deps, f.chatId);
		assert.equal(calls.prefix.length, 1);
		const record = chatStore.getChat(f.chatId)!;
		assert.equal(activeCompactionOf(record.messages), null);
		assert.deepEqual(record.turns?.map((turn) => turn.kind), ["compaction-attempt"], "the billed calls are kept as an attempt");
		assert.equal(lastRequestOf(f.chatId), undefined);
	});

	it("a compaction that stays beneath the threshold keeps the capture", async () => {
		const f = await live("consume skipped");
		const { deps, calls } = depsFor(f.chatId, undefined, { ...liveDeps(f.chatId), thresholdTokens: 10_000_000 });
		await ensureCompacted(deps, f.chatId);
		assert.equal(calls.prefix.length + calls.text.length, 0);
		assert.ok(lastRequestOf(f.chatId));
	});
});

// ── reply validation ────────────────────────────────────────────────────────

describe("prefix reply validation", () => {
	const reply = (content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "stop") =>
		() => withUsage(fauxAssistantMessage(content, { stopReason }), usage(10, 200, 50_000));
	const sections = (headings: readonly string[], body = (i: number) => `Section ${i + 1} content.`) =>
		headings.map((heading, i) => `${heading}\n${body(i)}`).join("\n\n");
	const [learner, arc, plan, moment] = SUMMARY_HEADINGS;

	for (const [label, make] of [
		["tutor chatter", reply([fauxText("Great work! Let's try the next question about fractions.")])],
		["a refusal as text", reply([fauxText("I can't help with summarising this conversation.")])],
		["a missing heading", reply([fauxText(sections([learner, plan, moment]))])],
		["reordered headings", reply([fauxText(sections([arc, learner, plan, moment]))])],
		["an empty section", reply([fauxText(sections(SUMMARY_HEADINGS, (i) => (i === 1 ? "  \n" : "content")))])],
		["an empty last section", reply([fauxText(`${sections([learner, arc, plan])}\n\n${moment}\n\n`)])],
		["a heading inside a line", reply([fauxText(SUMMARY.replace(`${arc}\n`, `See ${arc}\n`))])],
		["a preamble before the first heading", reply([fauxText(`Here is the summary.\n\n${SUMMARY}`)])],
		["a heading in an indented code block", reply([fauxText(SUMMARY.replace(`${arc}\n`, `    ${arc}\n`))])],
		["an extra heading after the last section", reply([fauxText(`${SUMMARY}\n\n## Notes\nLast words.`)])],
		["an empty last section followed by an extra heading", reply([fauxText(`${sections([learner, arc, plan])}\n\n${moment}\n\n## Notes\nLast words.`)])],
		["a section whose only content is an empty fenced block", reply([fauxText(sections(SUMMARY_HEADINGS, (i) => (i === 2 ? "```\n```" : "content")))])],
		["a section whose only content is a bare fence", reply([fauxText(sections(SUMMARY_HEADINGS, (i) => (i === 3 ? "~~~" : "content")))])],
		["a section whose only content is a thematic break", reply([fauxText(sections(SUMMARY_HEADINGS, (i) => (i === 0 ? "---\n" : "content")))])],
		["a section whose only content is an HTML comment", reply([fauxText(sections(SUMMARY_HEADINGS, (i) => (i === 1 ? "<!-- omitted -->" : "content")))])],
		["a section whose only content is raw HTML", reply([fauxText(sections(SUMMARY_HEADINGS, (i) => (i === 2 ? "<div>\n</div>" : "content")))])],
		["headings inside a fenced code block", reply([fauxText(`${learner}\nSee below.\n\n\`\`\`\n${sections([arc, plan, moment])}\n\`\`\`\n`)])],
		["headings inside a tilde fence", reply([fauxText(`${learner}\nSee below.\n\n~~~~md\n${sections([arc, plan, moment])}\n~~~~\n`)])],
		["a block-quoted heading", reply([fauxText(SUMMARY.replace(`${plan}\n`, `> ${plan}\n`))])],
		["an extra heading between two sections", reply([fauxText(SUMMARY.replace(`${plan}\n`, `## An aside\nMore.\n\n${plan}\n`))])],
		["a tool call", reply([fauxText(SUMMARY), fauxToolCall("quiz", {})], "toolUse")],
		["an error stop", reply([fauxText(SUMMARY)], "error")],
		["an aborted stop", reply([fauxText(SUMMARY)], "aborted")],
		["an output-limit stop", reply([fauxText(SUMMARY)], "length")],
	] as const) {
		it(`${label} falls back to the text summary`, async () => {
			const { chatId, captured } = fixture(`validation ${label}`);
			const { deps, calls } = depsFor(chatId, captured, {}, make);
			await ensureCompacted(deps, chatId);
			assert.equal(calls.prefix.length, 1);
			assert.equal(calls.text.length, 1);
			assert.ok(summaryOf(chatId).endsWith("TEXT SUMMARY"));
		});
	}

	it("a complete summary is saved, its text blocks joined", async () => {
		const { chatId, captured } = fixture("validation correct");
		const half = SUMMARY.indexOf(plan);
		const { deps, calls } = depsFor(chatId, captured, {}, reply([fauxText(SUMMARY.slice(0, half)), fauxText(`${SUMMARY.slice(half)}\r\n`)]));
		await ensureCompacted(deps, chatId);
		assert.equal(calls.text.length, 0);
		assert.ok(summaryOf(chatId).endsWith(SUMMARY));
	});

	it("a heading with a typographic apostrophe matches the required heading", async () => {
		const text = SUMMARY.replace("learner's", "learner’s");
		assert.notEqual(text, SUMMARY);
		const { chatId, captured } = fixture("validation typographic apostrophe");
		const { deps, calls } = depsFor(chatId, captured, {}, reply([fauxText(text)]));
		await ensureCompacted(deps, chatId);
		assert.equal(calls.text.length, 0);
		assert.ok(summaryOf(chatId).endsWith(text));
	});

	it("a section with inline code beside an HTML comment holds readable text", async () => {
		const text = sections(SUMMARY_HEADINGS, (i) => (i === 3 ? "`x + 1` <!-- note -->" : `Section ${i + 1} content.`));
		const { chatId, captured } = fixture("validation inline code");
		const { deps, calls } = depsFor(chatId, captured, {}, reply([fauxText(text)]));
		await ensureCompacted(deps, chatId);
		assert.equal(calls.text.length, 0);
	});

	it("a fenced block, a block quote or a level-3 heading stays inside a valid summary", async () => {
		const body = (i: number) => (i === 1 ? "Worked example:\n```\n## not a heading\n```\n> ## A quoted remark." : i === 3 ? "### Next step\nFractions." : `Section ${i + 1} content.`);
		const text = `\n\n${sections(SUMMARY_HEADINGS, body)}`;
		const { chatId, captured } = fixture("validation fenced content");
		const { deps, calls } = depsFor(chatId, captured, {}, reply([fauxText(text)]));
		await ensureCompacted(deps, chatId);
		assert.equal(calls.text.length, 0);
		assert.ok(summaryOf(chatId).endsWith(text.trim()));
	});
});

// ── usage ───────────────────────────────────────────────────────────────────

describe("prefix summary usage", () => {
	const reply = (text: string, stopReason: AssistantMessage["stopReason"], u: Usage) => () => withUsage(fauxAssistantMessage([fauxText(text)], { stopReason }), u);
	const run = async (label: string, overrides: Partial<CompactionDeps>, prefixReply?: () => AssistantMessage) => {
		const { chatId, captured } = fixture(label);
		const { deps } = depsFor(chatId, captured, overrides, prefixReply);
		await ensureCompacted(deps, chatId);
		return stepsOf(chatId);
	};

	it("a usable reply records one step", async () => {
		assert.deepEqual(await run("usage usable", {}, reply(SUMMARY, "stop", usage(10, 200, 50_000))), [[10, 200, 50_000]]);
	});

	it("an aborted reply that reports usage records its step before the text step", async () => {
		assert.deepEqual(await run("usage aborted", {}, reply("partial", "aborted", usage(0, 7, 50_000))), [[0, 7, 50_000], [1_000, 100, 0]]);
	});

	it("an error reply that reports no tokens records no step", async () => {
		assert.deepEqual(await run("usage zero error", {}, reply("", "error", zeroUsage())), [[1_000, 100, 0]]);
	});

	it("a thrown request records no step", async () => {
		assert.deepEqual(await run("usage thrown", { summarizePrefix: async () => { throw new Error("offline fixture"); } }), [[1_000, 100, 0]]);
	});

	it("an unusable reply and the text fallback record both steps in call order", async () => {
		assert.deepEqual(await run("usage fallback", {}, reply("Let's continue.", "stop", usage(10, 20, 50_000))), [[10, 20, 50_000], [1_000, 100, 0]]);
	});

	it("a reply that read less than 90% of the captured prompt from the cache logs a warning with both numbers and is still used", async (t) => {
		const warn = t.mock.method(console, "warn", () => undefined);
		const misses = () => warn.mock.calls.filter((call) => String(call.arguments[0]).includes("the provider missed part of the cache"));
		// The captured reply's prompt: 10 fresh, 0 read, 50,000 written.
		const capturedReply = (f: ReturnType<typeof fixture>) => ({ ...f.captured, reply: withUsage(f.captured.reply, usage(10, 20, 0, 50_000)) });
		for (const [label, read, warned] of [["none read", 0, true], ["partly read", 44_000, true], ["90% read", 45_009, false]] as const) {
			warn.mock.resetCalls();
			const f = fixture(`usage miss ${label}`);
			const { deps, calls } = depsFor(f.chatId, capturedReply(f), {}, reply(SUMMARY, "stop", usage(50_010 - read, 200, read, 100)));
			await ensureCompacted(deps, f.chatId);
			assert.equal(misses().length, warned ? 1 : 0, label);
			if (warned) {
				const text = String(misses()[0]!.arguments[0]);
				assert.ok(text.includes(f.chatId), label);
				assert.ok(text.includes(`read ${read} cached tokens of the 50010-token captured prompt`), text);
			}
			assert.equal(calls.text.length, 0, `${label}: the valid reply is still used`);
			assert.ok(summaryOf(f.chatId).endsWith(SUMMARY));
		}
	});

	it("a prefix step then a failed text call records one compaction-attempt entry", async () => {
		const f = fixture("attempt prefix then thrown text");
		const events: string[] = [];
		const off = subscribe((event) => { if (event.type === "record-changed" && event.chatId === f.chatId) events.push(event.type); });
		const { deps } = depsFor(f.chatId, f.captured, { summarize: async () => { throw new Error("offline fixture"); } },
			reply("Let's continue.", "stop", usage(10, 20, 50_000)));
		await ensureCompacted(deps, f.chatId);
		off();
		const record = chatStore.getChat(f.chatId)!;
		assert.equal(activeCompactionOf(record.messages), null);
		const [entry, ...others] = record.turns ?? [];
		assert.equal(others.length, 0);
		assert.equal(entry!.kind, "compaction-attempt");
		assert.equal(entry!.messageId, "a-final reply", "keyed to the saved record's last assistant message");
		assert.equal(entry!.model, MODEL_ID);
		assert.deepEqual(stepsOf(f.chatId), [[10, 20, 50_000]]);
		assert.deepEqual(events, ["record-changed"]);
	});

	it("a text call that hits the output limit records its usage in the attempt entry", async () => {
		const f = fixture("attempt text length");
		const { deps } = depsFor(f.chatId, undefined, {
			summarize: async () => { throw new SummaryFailedError("Compaction summary hit the output limit and is incomplete", usage(1_000, 4_096)); },
		});
		await ensureCompacted(deps, f.chatId);
		const record = chatStore.getChat(f.chatId)!;
		assert.equal(activeCompactionOf(record.messages), null);
		assert.deepEqual(record.turns?.map((turn) => turn.kind), ["compaction-attempt"]);
		assert.deepEqual(stepsOf(f.chatId), [[1_000, 4_096, 0]]);
	});

	it("the production text summariser surfaces the usage of a call that hit the output limit", async () => {
		const id = "length-fixture";
		const lengthModel = { ...MODEL, provider: id };
		const stream: StreamFunction = (m, c, options) => {
			faux.setResponses([withUsage(fauxAssistantMessage("Partial summary", { stopReason: "length" }), usage(700, 64))]);
			return faux.streamSimple(m, c, options);
		};
		piModels().setProvider(createProvider({ id, models: [lengthModel], auth: { apiKey: { name: "fixture", resolve: async () => ({ auth: {} }) } }, api: { stream, streamSimple: stream } }));
		try {
			const engine = piEngineForSpec({ provider: id, id: MODEL.id, thinkingLevel: "off" }, true, undefined, () => "none");
			const failure = await subagentSummarizer("Summarise.", engine).then(() => null, (err: unknown) => err);
			assert.ok(failure instanceof SummaryFailedError);
			assert.ok(failure.usage.output > 0, "the usage the provider reported");
		} finally {
			piModels().deleteProvider(id);
		}
	});

	it("a blank text summary after a prefix step records both steps; with no reported usage nothing is recorded", async () => {
		const f = fixture("attempt blank text");
		const { deps } = depsFor(f.chatId, f.captured, { summarize: async () => ({ summary: "  ", usage: usage(1_000, 3) }) },
			reply("Let's continue.", "stop", usage(10, 20, 50_000)));
		await ensureCompacted(deps, f.chatId);
		assert.deepEqual(stepsOf(f.chatId), [[10, 20, 50_000], [1_000, 3, 0]]);

		const g = fixture("attempt nothing reported");
		const quiet = depsFor(g.chatId, g.captured, {
			summarize: async () => ({ summary: "", usage: zeroUsage() }),
			summarizePrefix: async () => { throw new Error("offline fixture"); },
		});
		await ensureCompacted(quiet.deps, g.chatId);
		assert.equal(chatStore.getChat(g.chatId)!.turns?.length ?? 0, 0);
	});
});

// ── the deadline ────────────────────────────────────────────────────────────

describe("the prefix summary deadline", () => {
	/** A prefix summarizer that settles only when its signal aborts. */
	const untilAborted = (seen: AbortSignal[]) => async (request: PrefixSummaryRequest) => {
		seen.push(request.signal);
		await new Promise<void>((resolve) => request.signal.addEventListener("abort", () => resolve()));
		return withUsage(fauxAssistantMessage("", { stopReason: "aborted" }), usage(0, 5, 50_000));
	};

	it(`aborts the request after ${PREFIX_SUMMARY_DEADLINE_MS / 1_000} seconds and falls back to the text call`, async (t) => {
		assert.equal(PREFIX_SUMMARY_DEADLINE_MS, 180_000);
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const f = fixture("deadline text");
		const seen: AbortSignal[] = [];
		const { deps, calls } = depsFor(f.chatId, f.captured, { summarizePrefix: untilAborted(seen) });
		const running = ensureCompacted(deps, f.chatId);
		await tick();
		assert.equal(seen.length, 1);
		t.mock.timers.tick(PREFIX_SUMMARY_DEADLINE_MS - 1);
		assert.equal(seen[0]!.aborted, false);
		t.mock.timers.tick(1);
		assert.equal(seen[0]!.aborted, true);
		await running;
		assert.equal(calls.text.length, 1);
		assert.ok(summaryOf(f.chatId).endsWith("TEXT SUMMARY"));
		assert.deepEqual(stepsOf(f.chatId), [[0, 5, 50_000], [1_000, 100, 0]]);
	});

	it("under requirePrefix, an aborted request ends without a marker and records its usage", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const f = fixture("deadline require prefix");
		const seen: AbortSignal[] = [];
		const { deps, calls } = depsFor(f.chatId, f.captured, { summarizePrefix: untilAborted(seen), requirePrefix: true, prefixSummary: false });
		const running = ensureCompacted(deps, f.chatId);
		await tick();
		t.mock.timers.tick(PREFIX_SUMMARY_DEADLINE_MS);
		await running;
		assert.equal(calls.text.length, 0);
		const record = chatStore.getChat(f.chatId)!;
		assert.equal(activeCompactionOf(record.messages), null);
		assert.deepEqual(record.turns?.map((turn) => turn.kind), ["compaction-attempt"]);
		assert.deepEqual(stepsOf(f.chatId), [[0, 5, 50_000]]);
	});

	it("the production prefix summarizer passes the deadline signal to the stream", async () => {
		const f = fixture("deadline signal on the wire");
		const signals: Array<AbortSignal | undefined> = [];
		const engine = { model: MODEL, level: "high", streamFn: ((m, c, options) => {
			signals.push(options?.signal);
			faux.setResponses([fauxAssistantMessage(SUMMARY)]);
			return faux.streamSimple(m, c, options);
		}) as StreamFunction };
		const { deps } = depsFor(f.chatId, f.captured, { engine: engine as never, summarizePrefix: undefined });
		await ensureCompacted(deps, f.chatId);
		assert.equal(signals.length, 1);
		assert.ok(signals[0] instanceof AbortSignal);
		assert.ok(summaryOf(f.chatId).endsWith(SUMMARY));
	});
});

// ── idle compaction sends one request at most ───────────────────────────────

describe("requirePrefix sends one request at most", () => {
	for (const [label, prefixReply, steps] of [
		["an unusable reply", () => withUsage(fauxAssistantMessage("Let's keep going!"), usage(10, 20, 50_000)), [[10, 20, 50_000]]],
		["an error reply with usage", () => withUsage(fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded" }), usage(10, 0, 50_000)), [[10, 0, 50_000]]],
		["an output-limit stop", () => withUsage(fauxAssistantMessage([fauxText(SUMMARY)], { stopReason: "length" }), usage(10, 4_096, 50_000)), [[10, 4_096, 50_000]]],
		["an error reply without usage", () => withUsage(fauxAssistantMessage("", { stopReason: "error" }), zeroUsage()), []],
	] as const) {
		it(`${label} sends no text call and records an attempt when tokens were reported`, async () => {
			const f = fixture(`require prefix ${label}`);
			const { deps, calls } = depsFor(f.chatId, f.captured, { requirePrefix: true, prefixSummary: false }, prefixReply);
			await ensureCompacted(deps, f.chatId);
			assert.equal(calls.prefix.length, 1);
			assert.equal(calls.text.length, 0);
			const record = chatStore.getChat(f.chatId)!;
			assert.equal(activeCompactionOf(record.messages), null);
			assert.deepEqual(record.turns?.map((turn) => turn.kind) ?? [], steps.length ? ["compaction-attempt"] : []);
			if (steps.length) assert.deepEqual(stepsOf(f.chatId), steps);
		});
	}

	it("a thrown request sends no text call and records nothing", async () => {
		const f = fixture("require prefix thrown");
		const { deps, calls } = depsFor(f.chatId, f.captured, { requirePrefix: true, summarizePrefix: async () => { throw new Error("offline fixture"); } });
		await ensureCompacted(deps, f.chatId);
		assert.equal(calls.text.length, 0);
		assert.equal(chatStore.getChat(f.chatId)!.turns?.length ?? 0, 0);
	});

	it("session deletion during the prefix call sends nothing further", async () => {
		const f = fixture("require prefix deleted");
		let release: () => void = () => {};
		const { deps, calls } = depsFor(f.chatId, f.captured, {
			requirePrefix: true,
			summarizePrefix: async (request) => {
				calls.prefix.push(request);
				await new Promise<void>((resolve) => { release = resolve; });
				return withUsage(fauxAssistantMessage("Let's keep going!"), usage(10, 20, 50_000));
			},
		});
		const running = ensureCompacted(deps, f.chatId);
		await tick();
		assert.equal(calls.prefix.length, 1);
		assert.equal((await deleteChatSession(f.chatId, "preserve-graph")).ok, true);
		release();
		await running;
		assert.equal(calls.text.length, 0);
		assert.equal(chatStore.getChat(f.chatId) ?? null, null);
	});
});

// ── the credential ──────────────────────────────────────────────────────────

describe("the credential the capture was made under", () => {
	/** A chat whose last request went through the real capture. */
	async function live(label: string) {
		const f = fixture(label, {}, [big("u1"), assistant("a1"), big("u2"), assistant("a2"), big("u3"), assistant("final reply", { usage: CACHED() })]);
		await captureOne(f.chatId, f.captured.reply, { retention: undefined, level: "high" }, MODEL, f.captured.context);
		assert.equal(lastRequestOf(f.chatId)?.credential, CREDENTIAL);
		return f;
	}

	for (const [label, change] of [
		["a replaced key", () => { process.env.ANTHROPIC_API_KEY = "replaced"; }],
		["a removed key", () => { delete process.env.ANTHROPIC_API_KEY; }],
		["a bearer token that now wins", () => { process.env.ANTHROPIC_AUTH_TOKEN = "token"; }],
	] as const) {
		it(`${label}: the prefix request is not sent and the capture is cleared`, async () => {
			for (const requirePrefix of [false, true]) {
				const f = await live(`credential ${label} ${requirePrefix}`);
				const { deps, calls } = depsFor(f.chatId, undefined, { lastRequest: () => lastRequestOf(f.chatId), now: undefined, requirePrefix });
				try {
					change();
					await ensureCompacted(deps, f.chatId);
				} finally {
					process.env.ANTHROPIC_API_KEY = "fixture";
					delete process.env.ANTHROPIC_AUTH_TOKEN;
				}
				assert.equal(calls.prefix.length, 0, `${requirePrefix}: no prefix request`);
				assert.equal(calls.text.length, requirePrefix ? 0 : 1, `${requirePrefix}: the size-triggered compaction keeps its text call`);
				assert.equal(lastRequestOf(f.chatId), undefined, `${requirePrefix}: the capture is cleared`);
			}
		});
	}

	it("the same credential keeps the prefix path", async () => {
		const f = await live("credential unchanged");
		const { deps, calls } = depsFor(f.chatId, undefined, { lastRequest: () => lastRequestOf(f.chatId), now: undefined });
		await ensureCompacted(deps, f.chatId);
		assert.equal(calls.prefix.length, 1);
	});
});

// ── a reply another model served ────────────────────────────────────────────

describe("a prefix reply another model served", () => {
	const served = () => ({ ...withUsage(fauxAssistantMessage([fauxText(SUMMARY)]), usage(10, 200, 50_000)), responseModel: "fallback-model" });

	it("is unusable: the size-triggered compaction falls back to the text call, and the reply's usage is an attempt of the serving model", async (t) => {
		const warn = t.mock.method(console, "warn", () => undefined);
		const f = fixture("served size");
		const { deps, calls } = depsFor(f.chatId, f.captured, {}, served);
		await ensureCompacted(deps, f.chatId);
		assert.equal(calls.prefix.length, 1);
		assert.equal(calls.text.length, 1);
		assert.ok(summaryOf(f.chatId).endsWith("TEXT SUMMARY"));
		const turns = chatStore.getChat(f.chatId)!.turns!;
		assert.deepEqual(turns.map((turn) => [turn.kind, turn.model]), [["compaction-attempt", "anthropic:fallback-model"], [undefined, MODEL_ID]]);
		assert.deepEqual(turns[0]!.steps.map((step) => step.outputTokens), [200]);
		assert.deepEqual(turns[1]!.steps.map((step) => step.outputTokens), [100], "the marker's entry holds the text call only");
		assert.ok(warn.mock.calls.some((call) => String(call.arguments[0]).includes("served by fallback-model")));
	});

	it("ends idle compaction with the attempt recorded", async (t) => {
		t.mock.method(console, "warn", () => undefined);
		const f = fixture("served idle");
		const { deps, calls } = depsFor(f.chatId, f.captured, { requirePrefix: true }, served);
		await ensureCompacted(deps, f.chatId);
		assert.equal(calls.text.length, 0);
		const record = chatStore.getChat(f.chatId)!;
		assert.equal(activeCompactionOf(record.messages), null);
		assert.deepEqual(record.turns!.map((turn) => [turn.kind, turn.model]), [["compaction-attempt", "anthropic:fallback-model"]]);
	});

	it("the same model id in responseModel is the requested model", async () => {
		const f = fixture("served same");
		const { deps, calls } = depsFor(f.chatId, f.captured, {}, () => ({ ...withUsage(fauxAssistantMessage([fauxText(SUMMARY)]), usage(10, 200, 50_000)), responseModel: MODEL.id }));
		await ensureCompacted(deps, f.chatId);
		assert.equal(calls.text.length, 0);
		assert.ok(summaryOf(f.chatId).endsWith(SUMMARY));
	});
});

// ── usage on every text summary exit ────────────────────────────────────────

describe("text summary usage", () => {
	/** A provider whose one reply is `reply`, and an engine on it. The faux
	 * provider counts the prompt and output tokens itself. */
	function replyingEngine(id: string, reply: () => AssistantMessage) {
		const model = { ...MODEL, provider: id };
		const stream: StreamFunction = (m, c, options) => {
			faux.setResponses([reply()]);
			return faux.streamSimple(m, c, options);
		};
		piModels().setProvider(createProvider({ id, models: [model], auth: { apiKey: { name: "fixture", resolve: async () => ({ auth: {} }) } }, api: { stream, streamSimple: stream } }));
		return piEngineForSpec({ provider: id, id: MODEL.id, thinkingLevel: "off" }, true, undefined, () => "none");
	}

	it("the production text summariser surfaces the usage of an error reply", async () => {
		const id = "error-usage-fixture";
		try {
			const engine = replyingEngine(id, () => withUsage(fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded" }), usage(700, 3)));
			const failure = await subagentSummarizer("Summarise.", engine).then(() => null, (err: unknown) => err);
			assert.ok(failure instanceof SummaryFailedError);
			assert.equal(failure.message, "overloaded");
			assert.ok(failure.usage.input > 0, "the prompt tokens the provider reported");
		} finally {
			piModels().deleteProvider(id);
		}
	});

	it("an error reply with usage from the production summariser is recorded as an attempt", async () => {
		const id = "error-attempt-fixture";
		try {
			const textSummaryEngine = replyingEngine(id, () => withUsage(fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded" }), usage(700, 3)));
			const f = fixture("text error attempt");
			const { deps } = depsFor(f.chatId, undefined, { textSummaryEngine, summarize: undefined });
			await ensureCompacted({ ...deps, summarize: subagentSummarizer }, f.chatId);
			const record = chatStore.getChat(f.chatId)!;
			assert.equal(activeCompactionOf(record.messages), null);
			assert.deepEqual(record.turns?.map((turn) => turn.kind), ["compaction-attempt"]);
			const [step, ...others] = stepsOf(f.chatId);
			assert.equal(others.length, 0);
			assert.ok(step![0]! > 0, "the error reply's prompt tokens");
		} finally {
			piModels().deleteProvider(id);
		}
	});

	it("a call that reported no tokens is not a step, on success or failure", async () => {
		const ok = fixture("zero steps success");
		const okDeps = depsFor(ok.chatId, ok.captured, { summarize: async () => ({ summary: "TEXT SUMMARY", usage: zeroUsage() }) },
			() => withUsage(fauxAssistantMessage("Let's continue."), usage(10, 20, 50_000)));
		await ensureCompacted(okDeps.deps, ok.chatId);
		assert.ok(summaryOf(ok.chatId).endsWith("TEXT SUMMARY"));
		assert.deepEqual(stepsOf(ok.chatId), [[10, 20, 50_000]], "the zero-token text call is not a step");

		const none = fixture("zero steps none");
		const noneDeps = depsFor(none.chatId, undefined, { summarize: async () => ({ summary: "TEXT SUMMARY", usage: zeroUsage() }) });
		await ensureCompacted(noneDeps.deps, none.chatId);
		assert.ok(summaryOf(none.chatId).endsWith("TEXT SUMMARY"));
		assert.equal(chatStore.getChat(none.chatId)!.turns?.length ?? 0, 0, "no step: no entry");

		const failed = fixture("zero steps failure");
		const failedDeps = depsFor(failed.chatId, undefined, { summarize: async () => { throw new SummaryFailedError("incomplete", zeroUsage()); } });
		await ensureCompacted(failedDeps.deps, failed.chatId);
		assert.equal(chatStore.getChat(failed.chatId)!.turns?.length ?? 0, 0);
	});
});

// ── the opt-in setting ──────────────────────────────────────────────────────

describe("the prefixSummary setting", () => {
	it("off, the turn-start gate and the settle kick use the text call; on, both use the prefix", async () => {
		for (const prefixSummary of [false, true]) {
			const gate = fixture(`setting gate ${prefixSummary}`);
			assert.equal(await pathOf(gate.chatId, gate.captured, { prefixSummary }), prefixSummary ? "prefix" : "text", `gate ${prefixSummary}`);
			const kick = fixture(`setting kick ${prefixSummary}`);
			const { deps, calls } = depsFor(kick.chatId, kick.captured, { prefixSummary });
			kickCompaction(() => deps, kick.chatId);
			await awaitCompaction(kick.chatId);
			assert.equal(calls.prefix.length, prefixSummary ? 1 : 0, `kick ${prefixSummary}`);
			assert.equal(calls.text.length, prefixSummary ? 0 : 1, `kick ${prefixSummary}`);
		}
	});

	it("off, idle compaction (requirePrefix) still uses the prefix", async () => {
		const f = fixture("setting idle");
		const { deps, calls } = depsFor(f.chatId, f.captured, { prefixSummary: false, requirePrefix: true });
		kickCompaction(() => deps, f.chatId);
		await awaitCompaction(f.chatId);
		assert.equal(calls.prefix.length, 1);
		assert.equal(calls.text.length, 0);
	});
});

// ── a real Agent turn ───────────────────────────────────────────────────────

describe("the structural guard against a real Agent turn", () => {
	it("the captured request, after its system message, equals the saved projection before the last reply", async () => {
		const chat = chatStore.createChat("real agent");
		const earlier = toLlmMessages([big("old"), assistant("old reply")]);
		const marker = (keptId: string) => newCompactionMarker("EARLIER SUMMARY", { firstKeptMessageId: keptId, tokensBefore: 1, at: "fixture" });
		const kept = big("u1");
		const saved: LhMessage[] = [
			{ ...(earlier[0] as LhMessage), id: "old" }, { ...(earlier[1] as LhMessage), id: "old-reply" },
			kept, assistant("a1"), marker(kept.id),
			{ id: "plan", role: "custom", customType: "plan-block", content: "", display: true, details: {}, timestamp: 4 } as LhMessage,
			big("u2"), assistant("a2"),
		];
		chatStore.saveMessages(chat.id, saved);
		const streamed: Array<{ messages: Message[]; options: SimpleStreamOptions | undefined }> = [];
		const fakeStream: StreamFunction = (model, context, options) => {
			streamed.push({ messages: context.messages, options });
			return faux.streamSimple(model, context, options);
		};
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("again", {}, { id: "again-1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("final reply")]),
		]);
		const agent = createTeacherAgent(undefined, {
			engine: { model: MODEL, level: "off", streamFn: captureRequests(chat.id, fakeStream, () => ({ retention: undefined, level: "off" })) },
			chatId: chat.id,
			messages: saved as never,
			tools: { again: { name: "again", label: "again", description: "fixture", parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text", text: "done" }], details: {} }) } },
		});
		await agent.prompt({ ...big("u3"), id: "u3" } as never);
		await tick();
		assert.equal(streamed.length, 2, "a tool step and a final reply");
		// The record keeps everything but the agent's leading system message
		// (ui-stream's settle drops that role), and is read back from JSON.
		const record = agent.state.messages.filter((message) => message.role !== "system") as LhMessage[];
		chatStore.saveMessages(chat.id, record);

		const captured = lastRequestOf(chat.id)!;
		assert.ok(captured, "the faux provider reported cache tokens for the session");
		assert.equal(captured.context.messages, streamed[1]!.messages, "the capture holds the last request as sent");
		assert.equal(captured.reply, record.at(-1), "the reply is the message the agent saved");
		const projection = toLlmMessages(chatStore.getChat(chat.id)!.messages as never);
		const lastAssistant = projection.map((message) => message.role).lastIndexOf("assistant");
		assert.equal(captured.context.messages[0]!.role, "system");
		assert.deepEqual(JSON.parse(JSON.stringify(captured.context.messages.slice(1))), projection.slice(0, lastAssistant),
			"one for one, in order, after the leading system message");

		// The service takes the prefix path on that pair.
		const { deps, calls } = depsFor(chat.id, undefined, {
			engine: { model: MODEL, level: "off" } as never,
			lastRequest: () => lastRequestOf(chat.id),
			now: () => captured.sentAt + 1_000,
		});
		await ensureCompacted(deps, chat.id);
		assert.equal(calls.prefix.length, 1);
		assert.equal(calls.text.length, 0);
		const sent = calls.prefix[0]!.context.messages;
		assert.deepEqual(sent.slice(0, captured.context.messages.length), captured.context.messages);
		assert.deepEqual(sent.slice(captured.context.messages.length, -1), projection.slice(lastAssistant));
		// What the agent loop passes, reduced to the replay allowlist.
		assert.deepEqual(Object.keys(streamed[1]!.options!).sort(), [
			"afterToolCall", "apiKey", "beforeToolCall", "convertToLlm", "finishTurn", "getApiKey", "getFollowUpMessages",
			"getSteeringMessages", "identity", "maxRetryDelayMs", "model", "onPayload", "onProviderStreamEvent", "onResponse",
			"prepareNextTurn", "prepareRequest", "reasoning", "sessionId", "signal", "thinkingBudgets", "toolExecution",
			"transformContext", "transport",
		]);
		const replayed = calls.prefix[0]!.options as Record<string, unknown>;
		assert.deepEqual(Object.keys(replayed).sort(), ["identity", "sessionId", "transport"]);
		assert.equal(replayed.sessionId, chat.id);
		assert.deepEqual(replayed.identity, streamed[1]!.options!.identity);
	});

	it("a question pose that ends the run leaves the pose and its result after the captured reply", async () => {
		const chat = chatStore.createChat("real agent question");
		const saved: LhMessage[] = [big("u1"), assistant("a1"), big("u2"), assistant("a2")];
		chatStore.saveMessages(chat.id, saved);
		const question = QUESTION_TOOLS[0];
		faux.setResponses([fauxAssistantMessage([fauxText("A question for you."), fauxToolCall(question, {}, { id: "ask-1" })], { stopReason: "toolUse" })]);
		const agent = createTeacherAgent(undefined, {
			engine: { model: MODEL, level: "off", streamFn: captureRequests(chat.id, faux.streamSimple, () => ({ retention: undefined, level: "off" })) },
			chatId: chat.id,
			messages: saved as never,
			tools: { [question]: { name: question, label: question, description: "fixture", parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text", text: "Question posed." }], details: {} }) } },
		});
		await agent.prompt({ ...big("u3"), id: "u3" } as never);
		await tick();
		const record = agent.state.messages.filter((message) => message.role !== "system") as LhMessage[];
		assert.deepEqual(record.slice(-2).map((message) => message.role), ["assistant", "toolResult"], "the pose ended the run");
		chatStore.saveMessages(chat.id, record);
		const captured = lastRequestOf(chat.id)!;
		assert.ok(captured);
		const { deps, calls } = depsFor(chat.id, undefined, {
			engine: { model: MODEL, level: "off" } as never,
			lastRequest: () => lastRequestOf(chat.id),
			now: () => captured.sentAt + 1_000,
		});
		await ensureCompacted(deps, chat.id);
		assert.equal(calls.prefix.length, 1);
		const sent = calls.prefix[0]!.context.messages;
		assert.deepEqual(sent.slice(captured.context.messages.length).map((message) => message.role), ["assistant", "toolResult", "user"]);
	});

	it("a question still waiting after persistence is described as waiting in the summary request only", async () => {
		const chat = chatStore.createChat("real agent waiting question");
		const saved: LhMessage[] = [big("u1"), assistant("a1"), big("u2"), assistant("a2")];
		chatStore.saveMessages(chat.id, saved);
		const question = "explain";
		assert.ok((QUESTION_TOOLS as readonly string[]).includes(question));
		const args = { type: "check", nodeId: "n", question: "Explain the slope.", correctAnswer: "The limit of secants." };
		faux.setResponses([fauxAssistantMessage([fauxText("A question for you."), fauxToolCall(question, args, { id: "ask-1" })], { stopReason: "toolUse" })]);
		const agent = createTeacherAgent(undefined, {
			engine: { model: MODEL, level: "off", streamFn: captureRequests(chat.id, faux.streamSimple, () => ({ retention: undefined, level: "off" })) },
			chatId: chat.id,
			messages: saved as never,
			tools: { [question]: { name: question, label: question, description: "fixture", parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text", text: "Question posed." }], details: {} }) } },
		});
		await agent.prompt({ ...big("u3"), id: "u3" } as never);
		await tick();
		// The production persistence path: the settled turn messages, without the
		// agent's leading system message, appended after the saved history.
		const turnMessages = agent.state.messages.filter((message) => message.role !== "system");
		persistTurn(chatStore, chat.id, saved.length, turnMessages, false);
		const record = chatStore.getChat(chat.id)!.messages;
		assert.equal(record.at(-1)!.role, "assistant", "persistence dropped the question acknowledgement");
		const interrupted = { type: "text", text: INTERRUPTED_TEXT };
		assert.deepEqual((toLlmMessages(record).at(-1) as Message & { role: "toolResult" }).content, [interrupted], "ordinary turns still read the interrupted result");

		const captured = lastRequestOf(chat.id)!;
		assert.ok(captured);
		const prefix = structuredClone(captured.context.messages);
		const { deps, calls } = depsFor(chat.id, undefined, {
			engine: { model: MODEL, level: "off" } as never,
			lastRequest: () => lastRequestOf(chat.id),
			now: () => captured.sentAt + 1_000,
		});
		await ensureCompacted(deps, chat.id);
		assert.equal(calls.prefix.length, 1);
		const sent = calls.prefix[0]!.context.messages;
		assert.deepEqual(sent.slice(0, prefix.length), prefix, "the captured prefix is unchanged");
		const tail = sent.slice(prefix.length);
		assert.deepEqual(tail.map((message) => message.role), ["assistant", "toolResult", "user"]);
		const result = tail[1] as Message & { role: "toolResult" };
		assert.equal(result.toolCallId, "ask-1");
		assert.deepEqual(result.content, [{ type: "text", text: QUESTION_WAITING_TEXT }]);
		assert.equal(QUESTION_WAITING_TEXT, "This question is still waiting for the learner's answer.");
		assert.deepEqual((toLlmMessages(chatStore.getChat(chat.id)!.messages).at(-1) as Message & { role: "toolResult" }).content, [interrupted],
			"the saved record's projection is unchanged");
	});
});

// ── the Anthropic payload pair ──────────────────────────────────────────────

describe("the Anthropic Messages payload of a captured request and its prefix request", () => {
	it("shares the system prompt, tools and leading messages, and moves the breakpoint to the instruction", async () => {
		const catalog = Array.isArray(ANTHROPIC_MODELS) ? ANTHROPIC_MODELS : Object.values(ANTHROPIC_MODELS as Record<string, Model<Api>>);
		const base = (catalog as Model<Api>[]).find((model) => model.id === "claude-sonnet-4-6")!;
		// The engine turns message threads off for direct Anthropic requests.
		const model = { ...base, compat: { ...base.compat, supportsMessageThreads: false } } as Model<Api>;
		const level: ThinkingLevel = "high";
		const payloads: Array<Record<string, unknown>> = [];
		// The engine's part of the request: auth, retention and reasoning. The
		// payload is recorded and the request stops before any network call.
		const engineStream: StreamFunction = (m, c, options) => anthropicStreamSimple(m as Model<"anthropic-messages">, c, {
			...options,
			apiKey: "sk-ant-fixture",
			cacheRetention: "short",
			reasoning: level,
			onPayload: (payload) => {
				payloads.push(structuredClone(payload) as Record<string, unknown>);
				throw new Error("CLOSED: payload recorded");
			},
		});
		const from = { api: model.api, provider: model.provider, model: model.id, usage: zeroUsage() };
		const chat = chatStore.createChat("anthropic payload");
		const saved: LhMessage[] = [
			big("u0"), assistant("a0"), big("u1"), assistant("a1 text"),
			big("u2"),
			{ id: "a1", role: "assistant", ...from, stopReason: "toolUse", timestamp: 2, content: [
				{ type: "thinking", thinking: "Check what they know.", thinkingSignature: "sig-a1" },
				{ type: "text", text: "A quick check first." },
				{ type: "toolCall", id: "toolu_01", name: "quiz", arguments: { topic: "fractions" } },
			] } as LhMessage,
			{ id: "r1", role: "toolResult", toolCallId: "toolu_01", toolName: "quiz", content: [{ type: "text", text: "The learner answered 3/4." }], isError: false, timestamp: 3 } as LhMessage,
			{ id: "a2", role: "assistant", ...from, stopReason: "stop", timestamp: 4, responseId: "msg_02", usage: usage(5, 50, 0, 400_000), content: [
				{ type: "thinking", thinking: "Correct; move on.", thinkingSignature: "sig-a2" },
				{ type: "text", text: "Right. Next, mixed numbers." },
			] } as LhMessage,
		];
		chatStore.saveMessages(chat.id, saved);
		const projection = toLlmMessages(saved);
		const context = normalizeContext({ systemPrompt: "SYSTEM PROMPT", tools: TOOLS, messages: projection.slice(0, 7) });
		const options: SimpleStreamOptions = { sessionId: chat.id, identity: { attribution: { name: "Fixture", url: "https://fixture.invalid" } } };
		await engineStream(model, context, options).result();
		const captured: LastRequest = {
			model, context, options, generation: 0, dispatchedAt: T0, requestSentAt: T0, sentAt: T0, credential: CREDENTIAL, lifetimeMs: SHORT_MS, expiresAt: T0 + SHORT_MS, modelId: `${model.provider}:${model.id}`,
			retention: "short", level, reply: projection[7] as AssistantMessage,
		};
		const { deps } = depsFor(chat.id, captured, {
			engine: { model, level, streamFn: engineStream },
			modelId: captured.modelId,
			cacheRetention: () => "short",
			summarizePrefix: undefined,
		});
		await ensureCompacted(deps, chat.id);
		assert.equal(payloads.length, 2, "the captured request and the prefix request");
		const [first, prefix] = payloads as [Record<string, unknown>, Record<string, unknown>];

		const strip = (value: unknown): unknown => JSON.parse(JSON.stringify(value), (key, inner) => (key === "cache_control" ? undefined : inner));
		const firstMessages = first.messages as Array<{ role: string; content: string | Array<Record<string, unknown>> }>;
		const prefixMessages = prefix.messages as typeof firstMessages;
		assert.deepEqual(strip(prefix.system), strip(first.system));
		assert.deepEqual(strip(prefix.tools), strip(first.tools));
		assert.deepEqual(strip(prefixMessages.slice(0, firstMessages.length)), strip(firstMessages));
		assert.ok(JSON.stringify(firstMessages).includes("sig-a1"), "the thinking signature reaches the wire");
		assert.ok(JSON.stringify(prefixMessages.slice(firstMessages.length)).includes("sig-a2"), "so does the reply's");

		// Message breakpoints: block positions across all messages. String
		// content is one text block.
		const blocksOf = (message: (typeof firstMessages)[number]) => (typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content);
		const breakpoints = (messages: typeof firstMessages) => messages.flatMap(blocksOf).flatMap((block, i) => (block.cache_control ? [i] : []));
		const blockTotal = (messages: typeof firstMessages) => messages.reduce((count, message) => count + blocksOf(message).length, 0);
		const [previous] = breakpoints(firstMessages);
		assert.equal(previous, blockTotal(firstMessages) - 1, "the captured request's breakpoint ends it");
		const [moved, ...others] = breakpoints(prefixMessages);
		assert.deepEqual(others, []);
		assert.equal(moved, blockTotal(prefixMessages) - 1);
		const instruction = prefixMessages.at(-1)!;
		assert.equal(instruction.role, "user");
		assert.equal(blocksOf(instruction).at(-1)!.text, buildPrefixCompactionInstruction({ planTreeText: null, kind: "teach" }));
		assert.ok(moved! - previous! <= PREFIX_SUFFIX_BLOCK_LIMIT, `the earlier breakpoint is ${moved! - previous!} blocks back`);
	});
});

// ── retention on the wire ───────────────────────────────────────────────────

describe("cache retention on each path's wire", () => {
	it("the prefix request sends the conversation preference and the text request sends none", async () => {
		const id = "prefix-wire-fixture";
		const wireModel = { ...MODEL, provider: id };
		const seen: Array<{ retention: SimpleStreamOptions["cacheRetention"]; system: Message | undefined; last: Message | undefined }> = [];
		const stream: StreamFunction = (m, c, options) => {
			seen.push({ retention: options?.cacheRetention, system: c.messages[0], last: c.messages.at(-1) });
			faux.setResponses([fauxAssistantMessage(SUMMARY)]);
			return faux.streamSimple(m, c, options);
		};
		piModels().setProvider(createProvider({ id, models: [wireModel], auth: { apiKey: { name: "fixture", resolve: async () => ({ auth: {} }) } }, api: { stream, streamSimple: stream } }));
		try {
			const spec = { provider: id, id: MODEL.id, thinkingLevel: "off" as const };
			const engine = piEngineForSpec(spec, true, undefined, () => "long");
			const textSummaryEngine = piEngineForSpec(spec, true, undefined, () => "none");
			for (const warm of [true, false]) {
				const f = fixture(`wire ${warm}`);
				const credential = (await credentialFingerprint(id))!;
				const captured = { ...f.captured, model: engine.model, modelId: `${id}:${MODEL.id}`, retention: "long" as const, level: engine.level, expiresAt: T0 + 3_600_000, credential };
				// No injected summarizers: the production paths run. The settle
				// kick does not skip them under NODE_ENV=test.
				kickCompaction(() => ({
					chatStore, engine, textSummaryEngine, modelId: `${id}:${MODEL.id}`, kind: "teach", thresholdTokens: 40_000, systemPromptTokens: 100,
					cacheRetention: () => "long", prefixSummary: true, lastRequest: () => (warm ? captured : undefined), now: () => T0 + 60_000,
				}), f.chatId);
				await awaitCompaction(f.chatId);
				const call = seen.at(-1)!;
				assert.equal(call.retention, warm ? "long" : "none");
				if (warm) {
					assert.ok(summaryOf(f.chatId).endsWith(SUMMARY));
					const system = call.system as Message & { role: "system"; sections?: Record<string, string> };
					assert.equal(system.sections?.learnHarnessWriting, WRITING_GUIDANCE, "the engine applies the writing context to the replay");
					assert.equal((captured.context.messages[0] as typeof system).sections?.learnHarnessWriting, undefined, "the capture is outside it");
					assert.deepEqual((call.last as Message & { role: "user" }).content, [{ type: "text", text: buildPrefixCompactionInstruction({ planTreeText: null, kind: "teach" }) }]);
				}
			}
			assert.equal(seen.length, 2, "one provider request per compaction");
		} finally {
			piModels().deleteProvider(id);
		}
	});
});

/**
 * Prefix-sharing compaction summaries. While the conversation's prompt cache
 * is warm, the summary request is the chat's last conversation request plus
 * the messages since and one instruction. Otherwise, or when that reply is
 * unusable, the text summary runs with caching turned off.
 *
 * Fake providers and injected functions only: no network.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import {
	createFauxCore,
	createProvider,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	normalizeContext,
	type Api,
	type AssistantMessage,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type StreamFunction,
	type Usage,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";

// Isolation before any store or runtime import.
const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lh-compaction-prefix-"));
const originalEnv = process.env, originalFetch = globalThis.fetch;
process.env = { PATH: originalEnv.PATH, HOME: directory, NODE_ENV: "test", NODE_TEST_CONTEXT: originalEnv.NODE_TEST_CONTEXT, LH_DATA_DIR: directory, LH_AUTH_FILE: path.join(directory, "auth.json") };
fs.writeFileSync(process.env.LH_AUTH_FILE!, "{}");
globalThis.fetch = async () => { throw new Error("CLOSED: unexpected network request"); };
const { chatStore } = await import("../src/store/chats.ts");
const { ensureCompacted, kickCompaction, awaitCompaction } = await import("../src/server/compaction.ts");
import type { CompactionDeps, PrefixSummaryRequest } from "../src/server/compaction.ts";
const { captureRequests, lastRequestOf, clearLastRequest } = await import("../src/server/last-request.ts");
import type { LastRequest } from "../src/server/last-request.ts";
const { activeCompactionOf, buildPrefixCompactionInstruction, newCompactionMarker, newUserMessage, toLlmMessages } = await import("../src/core/index.ts");
import type { LhMessage } from "../src/core/index.ts";
const { markUnadmittedUsage } = await import("../src/agent/subscription-request-cycle.ts");
const { piModels, piEngineForSpec } = await import("../src/agent/models.ts");
const { createTeacherAgent } = await import("../src/agent/teacher-agent.ts");
const { WRITING_GUIDANCE } = await import("../src/agent/writing-guidance.ts");

after(() => {
	process.env = originalEnv;
	globalThis.fetch = originalFetch;
	fs.rmSync(directory, { recursive: true, force: true });
});

// ── fixtures ────────────────────────────────────────────────────────────────

const faux = createFauxCore({});
const MODEL: Model<Api> = {
	...faux.getModel(),
	provider: "prefix-fixture",
	id: "chat-model",
	promptCache: { short: 300, long: 3_600 },
	cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
} as Model<Api>;
const MODEL_ID = `${MODEL.provider}:${MODEL.id}`;
const T0 = 1_000_000_000_000;
const TOOLS = [{ name: "quiz", description: "Ask the learner a graded question.", parameters: Type.Object({}) }];

const zeroUsage = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
const usage = (input: number, output: number, cacheRead = 0): Usage => ({ ...zeroUsage(), input, output, cacheRead, totalTokens: input + output + cacheRead });
const big = (text: string) => newUserMessage(`${text}: ${"x".repeat(100 * 1024)}`);
const assistant = (text: string, extra: Partial<AssistantMessage> = {}): LhMessage => ({
	id: `a-${text}`, role: "assistant", content: [{ type: "text", text }], api: MODEL.api, provider: MODEL.provider, model: MODEL.id,
	usage: zeroUsage(), stopReason: "stop", timestamp: 2, ...extra,
}) as LhMessage;

/** A saved chat over any test threshold whose last assistant message is the
 * reply to `captured`. The captured request is what the agent sent: the SDK's
 * leading system message, then the projection before that reply. */
function fixture(label: string, captureOverrides: Partial<LastRequest> = {}) {
	const chat = chatStore.createChat(label);
	const messages = [big("u1"), assistant("a1"), big("u2"), assistant("a2"), big("u3"), assistant("final reply")];
	chatStore.saveMessages(chat.id, messages);
	const projection = toLlmMessages(messages);
	const captured: LastRequest = {
		model: MODEL,
		context: normalizeContext({ systemPrompt: "SYSTEM PROMPT", tools: TOOLS, messages: projection.slice(0, -1) }),
		options: {
			sessionId: chat.id,
			reasoning: "high",
			maxTokens: 1_234,
			identity: { attribution: { name: "Fixture", url: "https://fixture.invalid" } },
			signal: new AbortController().signal,
			model: MODEL,
			convertToLlm: toLlmMessages,
			finishTurn: () => undefined,
			getSteeringMessages: async () => [],
		} as SimpleStreamOptions,
		dispatchedAt: T0,
		modelId: MODEL_ID,
		...captureOverrides,
	};
	return { chatId: chat.id, messages, projection, captured };
}

interface Calls { prefix: PrefixSummaryRequest[]; text: string[] }

function depsFor(chatId: string, captured: LastRequest | undefined, overrides: Partial<CompactionDeps> = {}, prefixReply?: () => AssistantMessage) {
	const calls: Calls = { prefix: [], text: [] };
	const deps: CompactionDeps = {
		chatStore,
		engine: { model: MODEL } as never,
		textSummaryEngine: { model: MODEL } as never,
		modelId: MODEL_ID,
		kind: "teach",
		thresholdTokens: 40_000,
		systemPromptTokens: 100,
		lastRequest: () => captured,
		now: () => T0 + 60_000,
		summarize: async (prompt) => {
			calls.text.push(prompt);
			return { summary: "TEXT SUMMARY", usage: usage(1_000, 100) };
		},
		summarizePrefix: async (request) => {
			calls.prefix.push(request);
			return prefixReply?.() ?? fauxAssistantMessage([fauxText("PREFIX SUMMARY")]);
		},
		...overrides,
	};
	return { deps, calls };
}

const stepsOf = (chatId: string) => chatStore.getChat(chatId)!.turns!.at(-1)!.steps.map((step) => [step.inputTokens, step.outputTokens, step.cacheReadTokens]);
const summaryOf = (chatId: string) => activeCompactionOf(chatStore.getChat(chatId)!.messages)!.content;

// ── path selection ──────────────────────────────────────────────────────────

describe("compaction summary path selection", () => {
	it("a warm capture from the same model uses the prefix path", async () => {
		const { chatId, captured } = fixture("warm");
		const { deps, calls } = depsFor(chatId, captured);
		await ensureCompacted(deps, chatId);
		assert.equal(calls.prefix.length, 1);
		assert.equal(calls.text.length, 0);
		assert.ok(summaryOf(chatId).endsWith("PREFIX SUMMARY"));
	});

	it("the cache lifetime must have more than ten seconds left, read with the engine's retention", async () => {
		// Pi default retention is short (300 s here).
		for (const [elapsed, retention, path] of [
			[289_999, undefined, "prefix"],
			[290_000, undefined, "text"],
			[1_000_000, "long", "prefix"],
			[3_590_000, "long", "text"],
			[1_000, "none", "text"],
		] as const) {
			const { chatId, captured } = fixture(`lifetime ${elapsed} ${retention}`);
			const { deps, calls } = depsFor(chatId, captured, { now: () => T0 + elapsed, cacheRetention: () => retention });
			await ensureCompacted(deps, chatId);
			assert.equal(calls.prefix.length ? "prefix" : "text", path, `${elapsed} ms with ${retention ?? "default"} retention`);
		}
	});

	it("missing capture, model mismatch, unknown lifetime, unknown prices and a failed structural guard use the text path", async () => {
		const cases: Array<[string, (f: ReturnType<typeof fixture>) => LastRequest | undefined]> = [
			["missing capture", () => undefined],
			["model mismatch", (f) => ({ ...f.captured, modelId: "prefix-fixture:other-model" })],
			["unknown lifetime", (f) => ({ ...f.captured, model: { ...MODEL, promptCache: undefined } })],
			["unknown prices", (f) => ({ ...f.captured, model: { ...MODEL, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } })],
			["one message short", (f) => ({ ...f.captured, context: normalizeContext({ systemPrompt: "SYSTEM PROMPT", messages: f.projection.slice(1, -1) }) })],
			["one message long", (f) => ({ ...f.captured, context: normalizeContext({ systemPrompt: "SYSTEM PROMPT", messages: f.projection }) })],
			["role sequence differs", (f) => ({ ...f.captured, context: normalizeContext({ systemPrompt: "SYSTEM PROMPT", messages: [
				f.projection[1]!, f.projection[0]!, ...f.projection.slice(2, -1),
			] }) })],
		];
		for (const [label, capture] of cases) {
			const f = fixture(label);
			const { deps, calls } = depsFor(f.chatId, capture(f));
			await ensureCompacted(deps, f.chatId);
			assert.equal(calls.prefix.length, 0, label);
			assert.equal(calls.text.length, 1, label);
			assert.ok(summaryOf(f.chatId).endsWith("TEXT SUMMARY"), label);
		}
		const f = fixture("no lastRequest dependency");
		const { deps, calls } = depsFor(f.chatId, f.captured, { lastRequest: undefined });
		await ensureCompacted(deps, f.chatId);
		assert.deepEqual([calls.prefix.length, calls.text.length], [0, 1]);
	});

	it("a captured request without a leading system message still lines up with the projection", async () => {
		const f = fixture("no system message");
		const captured = { ...f.captured, context: normalizeContext({ messages: f.projection.slice(0, -1) }) };
		const { deps, calls } = depsFor(f.chatId, captured);
		await ensureCompacted(deps, f.chatId);
		assert.equal(calls.prefix.length, 1);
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
		assert.deepEqual(sent.slice(0, original.length), original, "system prompt, tools and leading messages are unchanged");
		original.forEach((message, i) => assert.equal(sent[i], message, "the captured messages are reused as sent"));
		assert.deepEqual(sent.slice(original.length, -1), projection.slice(-1), "the reply to the captured request follows it");
		const instruction = sent.at(-1)! as Message & { role: "user" };
		assert.equal(instruction.role, "user");
		assert.deepEqual(instruction.content, [{ type: "text", text: buildPrefixCompactionInstruction({ planTreeText: null, kind: "teach" }) }]);
	});

	it("sends the captured wire options and drops the turn's handles", async () => {
		const { chatId, captured } = fixture("request options");
		const { deps, calls } = depsFor(chatId, captured);
		await ensureCompacted(deps, chatId);
		assert.deepEqual(calls.prefix[0]!.options, {
			sessionId: chatId,
			reasoning: "high",
			maxTokens: 1_234,
			identity: { attribution: { name: "Fixture", url: "https://fixture.invalid" } },
		});
	});

	it("the tail after the captured request includes tool results the projection adds", async () => {
		const chat = chatStore.createChat("tool tail");
		const call = { type: "toolCall", id: "call-1", name: "quiz", arguments: {} } as const;
		const messages = [big("u1"), assistant("a1"), big("u2"), assistant("q", { content: [call], stopReason: "toolUse" }),
			{ id: "r1", role: "toolResult", toolCallId: "call-1", toolName: "quiz", content: [{ type: "text", text: "Question posed." }], isError: false, timestamp: 3 } as LhMessage];
		chatStore.saveMessages(chat.id, messages);
		const projection = toLlmMessages(messages);
		const captured: LastRequest = { model: MODEL, context: normalizeContext({ systemPrompt: "SYSTEM", messages: projection.slice(0, 3) }), options: undefined, dispatchedAt: T0, modelId: MODEL_ID };
		const { deps, calls } = depsFor(chat.id, captured);
		await ensureCompacted(deps, chat.id);
		const sent = calls.prefix[0]!.context.messages;
		assert.deepEqual(sent.map((message) => message.role), ["system", "user", "assistant", "user", "assistant", "toolResult", "user"]);
		assert.equal(calls.prefix[0]!.options, undefined);
	});
});

// ── fallback and usage ──────────────────────────────────────────────────────

describe("prefix reply fallback and usage", () => {
	const reply = (content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "stop", u = usage(10, 200, 50_000)) =>
		() => ({ ...fauxAssistantMessage(content, { stopReason }), usage: u });

	it("a usable reply records one step for the prefix call", async () => {
		const { chatId, captured } = fixture("usable");
		const { deps } = depsFor(chatId, captured, {}, reply([fauxText("PREFIX "), fauxText("SUMMARY")]));
		await ensureCompacted(deps, chatId);
		assert.ok(summaryOf(chatId).endsWith("PREFIX SUMMARY"), "text blocks are concatenated");
		assert.deepEqual(stepsOf(chatId), [[10, 200, 50_000]]);
	});

	for (const [label, make, prefixBilled] of [
		["a tool call", reply([fauxText("Let me check."), fauxToolCall("quiz", {})], "toolUse"), true],
		["empty text", reply([fauxText("  \n ")]), true],
		["an error stop", reply([fauxText("partial")], "error"), true],
		["an aborted stop", reply([fauxText("partial")], "aborted"), false],
		["an output-limit stop", reply([fauxText("cut off")], "length"), true],
	] as const) {
		it(`${label} falls back to the text summary and records both billed calls`, async () => {
			const { chatId, captured } = fixture(label);
			const { deps, calls } = depsFor(chatId, captured, {}, make);
			await ensureCompacted(deps, chatId);
			assert.equal(calls.prefix.length, 1);
			assert.equal(calls.text.length, 1);
			assert.ok(summaryOf(chatId).endsWith("TEXT SUMMARY"));
			assert.deepEqual(stepsOf(chatId), prefixBilled ? [[10, 200, 50_000], [1_000, 100, 0]] : [[1_000, 100, 0]]);
		});
	}

	it("usage the subscription gate refused is not a step", async () => {
		const { chatId, captured } = fixture("unadmitted");
		const refused = usage(10, 200, 50_000);
		markUnadmittedUsage(refused);
		const { deps } = depsFor(chatId, captured, {}, reply([fauxText("cut off")], "length", refused));
		await ensureCompacted(deps, chatId);
		assert.deepEqual(stepsOf(chatId), [[1_000, 100, 0]]);
	});

	it("a thrown prefix request falls back to the text summary", async () => {
		const { chatId, captured } = fixture("thrown");
		const { deps, calls } = depsFor(chatId, captured, { summarizePrefix: async () => { throw new Error("offline fixture"); } });
		await ensureCompacted(deps, chatId);
		assert.equal(calls.text.length, 1);
		assert.deepEqual(stepsOf(chatId), [[1_000, 100, 0]]);
	});

	it("no marker means no usage, and the capture stays", async () => {
		const { chatId, captured } = fixture("empty everywhere");
		const stream: StreamFunction = (model, context, options) => {
			faux.setResponses([fauxAssistantMessage("reply")]);
			return faux.streamSimple(model, context, options);
		};
		await captureRequests(chatId, stream)(MODEL, captured.context, captured.options).result();
		const { deps, calls } = depsFor(chatId, undefined, {
			lastRequest: () => lastRequestOf(chatId),
			now: () => Date.now(),
			summarize: async () => ({ summary: "   ", usage: usage(1_000, 100) }),
		}, reply([fauxText("")]));
		await ensureCompacted(deps, chatId);
		assert.equal(calls.prefix.length, 1, "the prefix path ran and fell back to the empty text summary");
		const record = chatStore.getChat(chatId)!;
		assert.equal(activeCompactionOf(record.messages), null);
		assert.equal(record.turns?.length ?? 0, 0);
		assert.ok(lastRequestOf(chatId), "the capture still describes the next request");
	});
});

// ── capture ─────────────────────────────────────────────────────────────────

describe("captureRequests", () => {
	it("keeps the latest request per chat and calls through unchanged", async () => {
		const seen: Array<[string, unknown]> = [];
		const inner: StreamFunction = (model, context, options) => {
			seen.push([model.id, options]);
			faux.setResponses([fauxAssistantMessage("reply")]);
			return faux.streamSimple(model, context, options);
		};
		const first = captureRequests("capture-a", inner);
		const second = captureRequests("capture-b", inner);
		const one = normalizeContext({ messages: [newUserMessage("one")] });
		const two = normalizeContext({ messages: [newUserMessage("two")] });
		const options = { sessionId: "s" };
		assert.equal((await first(MODEL, one, options).result()).content[0]!.type, "text");
		await first(MODEL, two);
		await second(MODEL, one, options);
		assert.deepEqual(seen, [[MODEL.id, options], [MODEL.id, undefined], [MODEL.id, options]]);
		const a = lastRequestOf("capture-a")!;
		assert.equal(a.context, two);
		assert.equal(a.options, undefined);
		assert.equal(a.modelId, MODEL_ID);
		assert.ok(a.dispatchedAt > 0 && a.dispatchedAt <= Date.now());
		assert.equal(lastRequestOf("capture-b")!.context, one);
		clearLastRequest("capture-a");
		assert.equal(lastRequestOf("capture-a"), undefined);
		assert.ok(lastRequestOf("capture-b"));
	});

	it("a saved marker clears the chat's capture; a skipped compaction keeps it", async () => {
		const { chatId, captured } = fixture("clears");
		const stream: StreamFunction = (model, context, options) => {
			faux.setResponses([fauxAssistantMessage("reply")]);
			return faux.streamSimple(model, context, options);
		};
		await captureRequests(chatId, stream)(MODEL, captured.context, captured.options).result();
		const { deps } = depsFor(chatId, undefined, { lastRequest: () => lastRequestOf(chatId), now: () => Date.now() });
		await ensureCompacted({ ...deps, thresholdTokens: 10_000_000 }, chatId);
		assert.ok(lastRequestOf(chatId), "beneath the threshold nothing is saved and the capture stays");
		await ensureCompacted(deps, chatId);
		assert.ok(activeCompactionOf(chatStore.getChat(chatId)!.messages));
		assert.equal(lastRequestOf(chatId), undefined);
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
			engine: { model: MODEL, level: "off", streamFn: captureRequests(chat.id, fakeStream) },
			chatId: chat.id,
			messages: saved as never,
			tools: { again: { name: "again", label: "again", description: "fixture", parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text", text: "done" }], details: {} }) } },
		});
		await agent.prompt({ ...big("u3"), id: "u3" } as never);
		assert.equal(streamed.length, 2, "a tool step and a final reply");
		// The record keeps everything but the agent's leading system message
		// (ui-stream's settle drops that role).
		const record = agent.state.messages.filter((message) => message.role !== "system") as LhMessage[];
		chatStore.saveMessages(chat.id, record);

		const captured = lastRequestOf(chat.id)!;
		assert.equal(captured.context.messages, streamed[1]!.messages, "the capture holds the last request as sent");
		assert.equal(captured.modelId, MODEL_ID);
		const projection = toLlmMessages(record as never);
		const lastAssistant = projection.map((message) => message.role).lastIndexOf("assistant");
		assert.equal(captured.context.messages[0]!.role, "system");
		assert.deepEqual(captured.context.messages.slice(1), projection.slice(0, lastAssistant),
			"one for one, in order, after the leading system message");

		// The service takes the prefix path on that pair.
		const { deps, calls } = depsFor(chat.id, undefined, { lastRequest: () => lastRequestOf(chat.id), now: () => captured.dispatchedAt + 1_000 });
		await ensureCompacted(deps, chat.id);
		assert.equal(calls.prefix.length, 1);
		assert.equal(calls.text.length, 0);
		const sent = calls.prefix[0]!.context.messages;
		assert.deepEqual(sent.slice(0, -1), [...captured.context.messages, ...projection.slice(lastAssistant)]);
		// What the agent loop passes, minus the turn's signal, model and loop hooks.
		const replayed = calls.prefix[0]!.options as Record<string, unknown>;
		assert.deepEqual(Object.keys(captured.options!).sort(), [
			"afterToolCall", "apiKey", "beforeToolCall", "convertToLlm", "finishTurn", "getApiKey", "getFollowUpMessages",
			"getSteeringMessages", "identity", "maxRetryDelayMs", "model", "onPayload", "onProviderStreamEvent", "onResponse",
			"prepareNextTurn", "prepareRequest", "reasoning", "sessionId", "signal", "thinkingBudgets", "toolExecution",
			"transformContext", "transport",
		]);
		assert.deepEqual(Object.keys(replayed).sort(), [
			"apiKey", "identity", "maxRetryDelayMs", "onPayload", "onProviderStreamEvent", "onResponse", "reasoning",
			"sessionId", "thinkingBudgets", "transport",
		]);
		assert.equal(replayed.sessionId, chat.id);
		assert.equal(replayed.identity, captured.options!.identity);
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
			faux.setResponses([fauxAssistantMessage("WIRE SUMMARY")]);
			return faux.streamSimple(m, c, options);
		};
		piModels().setProvider(createProvider({ id, models: [wireModel], auth: { apiKey: { name: "fixture", resolve: async () => ({ auth: {} }) } }, api: { stream, streamSimple: stream } }));
		try {
			const spec = { provider: id, id: MODEL.id, thinkingLevel: "off" as const };
			const engine = piEngineForSpec(spec, true, undefined, () => "long");
			const textSummaryEngine = piEngineForSpec(spec, true, undefined, () => "none");
			for (const warm of [true, false]) {
				const f = fixture(`wire ${warm}`);
				const captured = { ...f.captured, model: engine.model, modelId: `${id}:${MODEL.id}` };
				// No injected summarizers: the production paths run. The settle
				// kick does not skip them under NODE_ENV=test.
				kickCompaction(() => ({
					chatStore, engine, textSummaryEngine, modelId: `${id}:${MODEL.id}`, kind: "teach", thresholdTokens: 40_000, systemPromptTokens: 100,
					cacheRetention: () => "long", lastRequest: () => (warm ? captured : undefined), now: () => T0 + 60_000,
				}), f.chatId);
				await awaitCompaction(f.chatId);
				assert.ok(summaryOf(f.chatId).endsWith("WIRE SUMMARY"));
				const call = seen.at(-1)!;
				assert.equal(call.retention, warm ? "long" : "none");
				if (warm) {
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

/**
 * THE COMPACTION SERVICE (owner round 14, 2026-10-05): the trigger
 * plumbing around core/compaction's pure cuts and markers.
 *
 * TOPOLOGY (why this is simple): question and problem poses TERMINATE
 * their runs, so the "user is thinking" pause is always a BETWEEN-RUNS
 * window. Compaction therefore never touches a live run:
 *
 *   - SETTLE KICK — a turn settles (onFinish, after persist) and the
 *     projected context is over threshold: the summary starts NOW, in
 *     the background, while the learner reads/answers — usually done
 *     long before the next input arrives.
 *   - TURN-START GATE — every turn (client POST or wake) awaits any
 *     in-flight compaction for its chat BEFORE appends or beginTurn;
 *     if the record is STILL over threshold (cold sessions, kicks that
 *     lost their engine), compaction runs synchronously inside the
 *     request. Structurally gated: nothing model-facing for the chat
 *     interleaves with a running compaction (owner ruling — minimal
 *     surface for anything to go wrong).
 *   - OVERFLOW RECOVERY — a run that dies on context length needs no
 *     special path: the next turn's gate compacts and the fresh run
 *     starts small.
 *
 * The summary is written by the session's OWN conversation model (owner
 * ruling). While the conversation's prompt cache is still warm, the summary
 * request is the conversation's last request plus the messages since and one
 * instruction, so the provider reads the cached prefix. Otherwise, or when
 * that reply is unusable, the zero-tool one-shot sub-agent summarises the
 * span as text without requesting caching. Usage lands in the chat's
 * append-only turns log (the money channel) keyed by the marker's id.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	evaluateCacheWarming,
	getPromptCacheTtlMs,
	normalizeContext,
	type Api,
	type AssistantMessage,
	type CacheRetention,
	type Message,
	type Model,
	type Usage,
} from "@earendil-works/pi-ai";
import {
	activeCompactionOf,
	buildCompactionPrompt,
	buildPrefixCompactionInstruction,
	compactionCutIndex,
	COMPACTION_RESERVE_TOKENS,
	estimateContextTokens,
	estimateTokens,
	newCompactionMarker,
	planTreeToText,
	serializeForSummary,
	toLlmMessages,
	type CompactionDetails,
	type ChatRecord,
	type LhMessage,
	type LhMarkerMessage,
} from "../core/index.ts";
import { emit } from "../core/events.ts";
import type { ChatStore } from "../core/ports.ts";
import type { PiEngine } from "../agent/models.ts";
import { runSubagent } from "../agent/subagents/pi-run.ts";
import { usageWasAdmitted } from "../agent/subscription-request-cycle.ts";
import { clearLastRequest, type LastRequest } from "./last-request.ts";
import { isTurnRunning } from "./turn-liveness.ts";

/** The summarizer's system prompt — server-owned operational framing,
 *  not model-facing doctrine (buildCompactionPrompt carries the shape). */
const SUMMARIZER_SYSTEM_PROMPT =
	"You summarise transcript spans from tutoring sessions. You receive the transcript span to summarise and write exactly the summary the instructions demand — nothing else, no preamble, no commentary about the task.";

/** The one-shot text summary call: zero tools, one turn, text out. The
 *  engine is the conversation's model with caching turned off
 *  (`textSummaryEngine`). Injectable for tests. */
export type Summarizer = (prompt: string, engine: PiEngine) => Promise<{ summary: string; usage: Usage }>;

/** A summary request built on the conversation's last request. */
export interface PrefixSummaryRequest {
	model: Model<Api>;
	context: LastRequest["context"];
	options: LastRequest["options"];
}

/** Send a prefix summary request and return the final assistant message.
 *  The engine is the conversation-preference engine. Injectable for tests. */
export type PrefixSummarizer = (request: PrefixSummaryRequest, engine: PiEngine) => Promise<AssistantMessage>;

/** The production prefix summarizer: one provider request through the
 *  engine's stream function. No agent loop runs, so no tool executes. */
async function streamPrefixSummary(request: PrefixSummaryRequest, engine: PiEngine): Promise<AssistantMessage> {
	return engine.streamFn(request.model, request.context, request.options).result();
}

/** The production text summarizer over the sub-agent seam. */
export async function subagentSummarizer(prompt: string, engine: PiEngine): Promise<{ summary: string; usage: Usage }> {
	let usage: Usage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const { text, newMessages } = await runSubagent([], {
		// The engine override is always present (the chat's own conversation
		// engine — owner ruling), so the role label never resolves an
		// engine; "researcher" is the least-wrong existing ModelRole label
		// for a one-shot text job (the cast documents the dead path).
		role: "researcher" as never,
		prompt,
		engine,
		systemPrompt: SUMMARIZER_SYSTEM_PROMPT,
		// Operational work for the foreground conversation, not a worker task.
		bypassWorkerRequestAdmission: true,
		onUsage: (u) => {
			usage = u;
		},
	});
	// A provider-declared incomplete response is not a usable checkpoint,
	// even when it contains nonempty text. Match Pi's compaction failure
	// semantics: leave the existing history and prior summary untouched.
	if (newMessages.some((message) => message.role === "assistant" && message.stopReason === "length")) {
		throw new Error("Compaction summary hit the output limit and is incomplete");
	}
	return { summary: text, usage };
}

/** Everything the service needs from its host (chat-handler wires the
 *  production versions; tests inject). */
export interface CompactionDeps {
	/** Eligibility only for NEW runs; structural waits still apply. */
	canStart?: () => boolean;
	chatStore: ChatStore;
	/** The chat's conversation engine, with the conversation's cache
	 *  retention. It sends the prefix summary request. */
	engine: PiEngine;
	/** The same model with cache retention "none". It sends the text
	 *  summary request. */
	textSummaryEngine: PiEngine;
	/** The cache retention reader `engine` applies; it sets the cache
	 *  lifetime the prefix path checks. Absent = Pi's default retention. */
	cacheRetention?: () => CacheRetention | undefined;
	/** The chat's last captured conversation request (last-request.ts). */
	lastRequest?: () => LastRequest | undefined;
	/** Clock for the cache lifetime check (tests); default Date.now. */
	now?: () => number;
	/** provider:id of the engine (usage + marker provenance). */
	modelId: string;
	/** The session kind (summarizer wording: tutor vs practice). */
	kind: "teach" | "practice" | "probe";
	/** The effective trigger threshold, RESOLVED by the caller:
	 *  min(settings threshold, contextWindow − reserve) — the owner's
	 *  effective-trigger ruling. The catalog window lookup is the
	 *  caller's (chat-handler has the model id at hand). */
	thresholdTokens: number;
	/** Opt-in reasoning accounting; absent/false uses the original heuristic. */
	includeReasoning?: boolean;
	/** The composed system prompt's token estimate (chars/4) — the
	 *  projection the provider actually receives starts with it. */
	systemPromptTokens: number;
	/** Trigger against a prospective request without recording/summarizing
	 * its new cargo. The cut and summary still use only saved history. */
	projectMessages?: (record: ChatRecord) => readonly LhMessage[];
	/** Injectable text summarizer (tests); default = the sub-agent one-shot. */
	summarize?: Summarizer;
	/** Injectable prefix summarizer (tests); default = one request through
	 *  `engine.streamFn`. */
	summarizePrefix?: PrefixSummarizer;
}

// ─── the prefix summary request ─────────────────────────────────────────────

/** The prefix path needs this much of the cache lifetime left. */
const PREFIX_CACHE_MARGIN_MS = 10_000;

/** Options the agent loop passes to its stream function that belong to the
 *  running turn rather than to the provider request. The replay drops them;
 *  every other option, including reasoning, session id and identity, is
 *  sent unchanged. */
const TURN_ONLY_OPTION_KEYS = [
	"signal",
	"model",
	"convertToLlm",
	"transformContext",
	"getApiKey",
	"getSteeringMessages",
	"getFollowUpMessages",
	"toolExecution",
	"beforeToolCall",
	"afterToolCall",
	"finishTurn",
	"prepareRequest",
	"prepareNextTurn",
] as const;

function replayOptions(options: LastRequest["options"]): LastRequest["options"] {
	if (!options) return undefined;
	const kept: Record<string, unknown> = { ...options };
	for (const key of TURN_ONLY_OPTION_KEYS) delete kept[key];
	return kept as LastRequest["options"];
}

/** Build the prefix summary request, or return null when the text path
 *  must run instead. The prefix path needs a captured request from the
 *  same model whose cache entry has at least ten seconds of its lifetime
 *  left, known prices, and a captured message list that matches the saved
 *  record (see the structural guard below). */
function prefixSummaryRequest(
	deps: CompactionDeps,
	messages: readonly LhMessage[],
	tokensBefore: number,
	instruction: string,
): PrefixSummaryRequest | null {
	const captured = deps.lastRequest?.();
	if (!captured || captured.modelId !== deps.modelId) return null;
	// The engine adds its cache retention to the options it receives, so the
	// captured options lack it. Add it back to read the entry's lifetime.
	const retention = deps.cacheRetention?.();
	const sentOptions = retention === undefined ? captured.options : { ...captured.options, cacheRetention: retention };
	const ttl = getPromptCacheTtlMs(captured.model, sentOptions);
	const now = (deps.now ?? Date.now)();
	if (ttl === undefined || now - captured.dispatchedAt >= ttl - PREFIX_CACHE_MARGIN_MS) return null;
	if (!evaluateCacheWarming(captured.model, tokensBefore, "idle").economicsAvailable) return null;

	// STRUCTURAL GUARD. The record never stores the agent's leading system
	// message, and the captured request is the one whose reply is the
	// record's last assistant message. So, after its leading system message,
	// the captured list must have one message per projected message before
	// that assistant message, with the same roles. Anything else (a retry
	// that hid failed messages, a refused side entry, a later edit) means the
	// record and the cached prefix have diverged.
	const projection = toLlmMessages(messages as readonly AgentMessage[]);
	let lastAssistant = -1;
	for (let i = projection.length - 1; i >= 0; i--) {
		if (projection[i]!.role === "assistant") {
			lastAssistant = i;
			break;
		}
	}
	if (lastAssistant === -1) return null;
	const sent = captured.context.messages;
	const conversation = sent[0]?.role === "system" ? sent.slice(1) : sent;
	if (conversation.length !== lastAssistant) return null;
	if (conversation.some((message, i) => message.role !== projection[i]!.role)) return null;

	const instructionMessage: Message = { role: "user", content: [{ type: "text", text: instruction }], timestamp: now };
	return {
		model: captured.model,
		context: normalizeContext({ messages: [...sent, ...projection.slice(lastAssistant), instructionMessage] }),
		options: replayOptions(captured.options),
	};
}

/** The summary in a prefix reply, or null when the reply is unusable: a
 *  tool call, empty text, or an error, abort or output-limit stop. */
function prefixSummaryText(reply: AssistantMessage): string | null {
	if (reply.stopReason === "error" || reply.stopReason === "aborted" || reply.stopReason === "length") return null;
	if (reply.content.some((block) => block.type === "toolCall")) return null;
	const text = reply.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map((block) => block.text)
		.join("");
	return text.trim() ? text : null;
}

// ─── the registry (module-global on globalThis, jobs.ts's pattern) ─────────

interface CompactionState {
	inFlight: Map<string, Promise<void>>;
}
const g = globalThis as typeof globalThis & { __lhCompaction?: CompactionState };
function state(): CompactionState {
	return (g.__lhCompaction ??= { inFlight: new Map() });
}

/** Is a compaction running for this chat? (The client status event's
 *  server-side twin — tests and the SSE emitter read it.) */
export function compactionInFlight(chatId: string): boolean {
	return state().inFlight.has(chatId);
}

/** Await any in-flight compaction for the chat — the structural gate
 *  every model interaction for the chat passes through. */
export async function awaitCompaction(chatId: string): Promise<void> {
	const running = state().inFlight.get(chatId);
	if (running) await running;
}

// ─── the effective threshold (owner ruling: min(setting, window − reserve)) ─

/** Resolve the effective trigger. Unknown window → the setting alone
 *  (honest: no fake window — the catalog-index precedent). */
export function effectiveThresholdTokens(settingTokens: number | undefined, contextWindowTokens: number | undefined): number {
	const setting = settingTokens ?? 150_000;
	if (contextWindowTokens === undefined) return setting;
	return Math.min(setting, Math.max(contextWindowTokens - COMPACTION_RESERVE_TOKENS, 1));
}

// ─── the estimate over the ACTIVE projection ────────────────────────────────

/** The projected context estimate: what the next LLM call would carry.
 *  THE TRIGGER LAW (pi's, verified 2026-10-05): anchor on the last
 *  assistant message's provider-reported usage — it already counted
 *  the system prompt, tool declarations, and the provider's own
 *  tokenizer — and chars/4-estimate ONLY messages appended after it.
 *  estimateContextTokens refuses anchors that predate a compaction
 *  marker (that usage described context the next request will NOT
 *  carry), so the fallback path runs the plain heuristic over the
 *  CUT-HONORED projection (never the dropped span) plus the additive
 *  prompt term the anchor would have covered. Supplying a model opts into
 *  reasoning-aware estimates; the service supplies it only when enabled. */
export function projectedContextTokens(messages: readonly LhMessage[], systemPromptTokens: number, model?: PiEngine["model"]): number {
	const est = estimateContextTokens(messages, model);
	if (est.lastUsageIndex !== null) return est.tokens;
	return estimateTokens(toLlmMessages(messages as readonly AgentMessage[]) as unknown as readonly LhMessage[], model) + systemPromptTokens;
}

// ─── the compaction run ─────────────────────────────────────────────────────

/** Run one compaction for the chat (the registry mutex is HELD by the
 *  caller — ensureCompacted). Reads the record fresh, cuts, summarizes,
 *  inserts the marker after the summarized messages, records usage,
 *  notifies. Never throws upward past the registry cleanup. */
async function compact(deps: CompactionDeps, chatId: string): Promise<void> {
	// The actual start seam, shared by preflight, background, and manual
	// callers. An earlier request check is insufficient: a competing answer
	// may claim ownership while ensureCompacted awaits the structural gate.
	// There is no await between this check and starting the summary; an
	// already-running compaction is still awaited by every preflight.
	if (isTurnRunning(chatId)) return;
	const record = deps.chatStore.getChat(chatId);
	if (!record) return;
	const messages = record.messages;
	const model = deps.includeReasoning ? deps.engine.model : undefined;
	const tokensBefore = projectedContextTokens(deps.projectMessages?.(record) ?? messages, deps.systemPromptTokens, model);
	if (tokensBefore <= deps.thresholdTokens) return; // settled beneath while we waited

	const cut = compactionCutIndex(messages, undefined, model);
	if (cut <= 0 || cut >= messages.length) return; // no history can be dropped

	// The previous compaction's kept boundary (chained compactions
	// summarize the old summary + what rode after it).
	const previous = activeCompactionOf(messages);
	const prevKept = previous ? messages.findIndex((m) => m.id === previous.details.firstKeptMessageId) : -1;
	// ANTI-CHURN GUARD: when the cut cannot advance past the previous
	// kept boundary, the span is empty (or repeats it) — the kept tail
	// alone carries the projection and re-summarizing the same span
	// cannot shrink it. Reachable only when the threshold sits below
	// kept-tail + summary (a hand-edited record below the settings
	// floor); skipping keeps the loop honest instead of churning.
	if (previous && prevKept !== -1 && cut <= prevKept) {
		console.info(
			`[chat ${chatId}] compaction skipped — the kept tail alone exceeds the threshold (raise it or shrink the tail)`,
		);
		return;
	}

	// The span: from the PREVIOUS kept boundary through the cut.
	let spanStart = 0;
	let priorSummary: string | null = null;
	if (previous && prevKept > 0) {
		spanStart = prevKept;
		priorSummary = previous.content;
	}
	const span = messages.slice(spanStart, cut);
	// The separately supplied prior summary replaces all summary markers
	// in this span. Without a resolved prior boundary, retain the existing
	// legacy fallback rather than silently discarding summary-only context.
	const summaryMessages = priorSummary
		? span.filter((m) => m.role !== "custom" || m.customType !== "compaction")
		: span;
	const spanText = serializeForSummary(summaryMessages);
	const fullSpan = priorSummary ? `[SYSTEM NOTE — prior compaction summary, still authoritative where not superseded]\n${priorSummary}\n\n${spanText}` : spanText;

	const planTreeText = planTreeToText(record.tree, messages);
	const prompt = buildCompactionPrompt({
		spanText: fullSpan,
		planTreeText,
		kind: deps.kind,
	});

	emit("compaction-changed", { chatId, running: true });
	try {
		// One usage entry per billed call, in call order.
		const billed: Usage[] = [];
		let summary: string | null = null;
		const request = prefixSummaryRequest(deps, messages, tokensBefore, buildPrefixCompactionInstruction({ planTreeText, kind: deps.kind }));
		if (request) {
			let reply: AssistantMessage | null = null;
			try {
				reply = await (deps.summarizePrefix ?? streamPrefixSummary)(request, deps.engine);
			} catch (err) {
				console.warn(`[chat ${chatId}] prefix compaction summary failed; summarising as text:`, err);
			}
			if (reply) {
				// The same billing rule as sub-agent runs: an aborted call or
				// usage the subscription gate refused is not a billed step.
				if (reply.stopReason !== "aborted" && usageWasAdmitted(reply.usage)) billed.push(reply.usage);
				summary = prefixSummaryText(reply);
			}
		}
		if (summary === null) {
			const summarize = deps.summarize ?? subagentSummarizer;
			const text = await summarize(prompt, deps.textSummaryEngine);
			billed.push(text.usage);
			summary = text.summary;
		}
		const trimmed = summary.trim();
		if (!trimmed) return; // an empty summary is a refusal artifact — leave the record honest

		const firstKept = messages[cut]!;
		const details: CompactionDetails = {
			firstKeptMessageId: firstKept.id,
			tokensBefore,
			model: deps.modelId,
			at: new Date().toISOString(),
		};
		const marker = newCompactionMarker(trimmed, details);
		// Re-read: the learner may skip or toggle while the summary runs.
		// The marker goes where the summarized chat ended, so the result
		// matches compacting first and acting after (#518).
		const current = deps.chatStore.getChat(chatId);
		if (!current) throw new Error(`Chat not found: ${chatId}`);
		const end = messages.length;
		deps.chatStore.saveMessages(chatId, [...current.messages.slice(0, end), marker, ...current.messages.slice(end)]);
		// The next conversation request starts from the summary, so the
		// captured request no longer describes it.
		clearLastRequest(chatId);
		// The money channel: the summary is a real model call on the
		// session's own engine — its usage keys to the marker (provenance:
		// the transcript shows the compaction divider at the marker).
		deps.chatStore.appendTurnUsage(chatId, {
			id: crypto.randomUUID(),
			messageId: marker.id,
			at: details.at,
			model: deps.modelId,
			steps: billed.map((usage) => ({
				inputTokens: usage.input,
				outputTokens: usage.output,
				cacheReadTokens: usage.cacheRead,
				cacheWriteTokens: usage.cacheWrite,
				cacheWrite1hTokens: usage.cacheWrite1h ?? 0,
				reasoningTokens: usage.reasoning ?? 0,
			})),
		});
		// Notify-then-fetch: the record gained the marker (the client's
		// dividers appear) and the status event ends the send gate.
		emit("record-changed", { chatId });
	} catch (err) {
		// A failed compaction leaves the record untouched — the next
		// turn-start gate retries (the same self-healing law as the
		// extraction trigger).
		console.error(`[chat ${chatId}] compaction failed:`, err);
	} finally {
		emit("compaction-changed", { chatId, running: false });
	}
}

/**
 * The gate + trigger in one: await any in-flight compaction, then — if
 * the record is STILL over threshold — run one synchronously (the
 * caller's request waits; the owner's structural-gate ruling). Idempotent
 * under concurrency through the registry mutex.
 */
export async function ensureCompacted(deps: CompactionDeps, chatId: string): Promise<void> {
	// Skipped under tests, the extraction-trigger precedent: scripted
	// chats are fixtures — the service itself is tested directly with an
	// injected summarizer.
	if (process.env.NODE_ENV === "test" && !deps.summarize) return;
	await awaitCompaction(chatId);
	// Another fresh preflight may have started a summary after our initial
	// structural check. Join it BEFORE any eligibility/threshold early exit:
	// those checks govern new runs, never permission to bypass a live one.
	const concurrent = state().inFlight.get(chatId);
	if (concurrent) {
		await concurrent;
		return;
	}
	if (deps.canStart?.() === false) return;
	const record = deps.chatStore.getChat(chatId);
	if (!record) return;
	const model = deps.includeReasoning ? deps.engine.model : undefined;
	if (projectedContextTokens(deps.projectMessages?.(record) ?? record.messages, deps.systemPromptTokens, model) <= deps.thresholdTokens) return;
	const admitted = state().inFlight.get(chatId);
	if (admitted) {
		await admitted;
		return;
	}
	const run = compact(deps, chatId);
	state().inFlight.set(chatId, run);
	try {
		await run;
	} finally {
		if (state().inFlight.get(chatId) === run) state().inFlight.delete(chatId);
	}
}

/**
 * The settle kick (fire-and-forget): the turn settled, the learner is
 * about to read/answer — if the projection is over threshold, the
 * summary starts NOW and finishes inside the pause. Wired at
 * chat-handler's onFinish tail; engineless or over-threshold-nothing
 * are silent no-ops. The next turn's ensureCompacted gate picks up
 * whatever this leaves running.
 */
export function kickCompaction(buildDeps: () => CompactionDeps | null, chatId: string): void {
	if (state().inFlight.has(chatId)) return;
	const deps = buildDeps();
	if (!deps || deps.canStart?.() === false) return;
	const record = deps.chatStore.getChat(chatId);
	if (!record) return;
	if (projectedContextTokens(record.messages, deps.systemPromptTokens, deps.includeReasoning ? deps.engine.model : undefined) <= deps.thresholdTokens) return;
	const run = compact(deps, chatId);
	state().inFlight.set(chatId, run);
	void run.finally(() => {
		if (state().inFlight.get(chatId) === run) state().inFlight.delete(chatId);
	});
}

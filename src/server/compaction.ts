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
	isCacheWarmingReplayable,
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
	SUMMARY_HEADINGS,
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
	/** The cache retention reader `engine` applies. The prefix path runs
	 *  only when it returns the retention the captured request used. */
	cacheRetention?: () => CacheRetention | undefined;
	/** The chat's published conversation request (last-request.ts). */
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
	/** Summarise only when the prefix summary request can be built (idle
	 *  compaction). Once that request is sent, the text fallback still
	 *  applies to an unusable reply. */
	requirePrefix?: boolean;
}

// ─── the prefix summary request ─────────────────────────────────────────────

/** The prefix path needs this much of the cache lifetime left. */
const PREFIX_CACHE_MARGIN_MS = 10_000;

/** The most content blocks the replay may add after the captured request.
 * Anthropic finds an earlier cache entry by looking back about 20 block
 * positions from a cache breakpoint. The replay moves the message breakpoint
 * from the end of the captured request to the instruction, so the captured
 * request's end must sit within that lookback. The count covers the
 * projected messages from the last assistant message onward plus the
 * instruction; 12 leaves room for blocks the provider conversion adds. */
export const PREFIX_SUFFIX_BLOCK_LIMIT = 12;

/** Deep equality over JSON data. A property whose value is undefined counts
 * as absent, because the saved record is read back from JSON. */
function sameData(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) return true;
	if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
	if (Array.isArray(a) !== Array.isArray(b)) return false;
	if (Array.isArray(a)) {
		const other = b as unknown[];
		return a.length === other.length && a.every((value, i) => sameData(value, other[i]));
	}
	const left = a as Record<string, unknown>;
	const right = b as Record<string, unknown>;
	const definedKeys = (value: Record<string, unknown>) => Object.keys(value).filter((key) => value[key] !== undefined);
	const leftKeys = definedKeys(left);
	if (leftKeys.length !== definedKeys(right).length) return false;
	return leftKeys.every((key) => right[key] !== undefined && sameData(left[key], right[key]));
}

/** Is the saved assistant message the captured request's reply? The record
 * stores the reply the agent received, and toLlmMessages strips only the
 * app's id and annotation fields from it. So the content blocks (text,
 * thinking with its signature, tool calls with their ids), the stop reason
 * and the response identity (response id, start timestamp, api, provider,
 * model) must all match. */
function isCapturedReply(saved: AssistantMessage, reply: AssistantMessage): boolean {
	return (
		saved.stopReason === reply.stopReason &&
		saved.responseId === reply.responseId &&
		saved.timestamp === reply.timestamp &&
		saved.api === reply.api &&
		saved.provider === reply.provider &&
		saved.model === reply.model &&
		sameData(saved.content, reply.content)
	);
}

/** Content blocks in a message; string content is one block. */
function blockCount(message: Message): number {
	return typeof message.content === "string" ? 1 : message.content.length;
}

/** Build the prefix summary request, or return null when the text path
 * must run instead. Every numbered condition must hold. */
function prefixSummaryRequest(
	deps: CompactionDeps,
	messages: readonly LhMessage[],
	tokensBefore: number,
	instruction: string,
	now: number,
): PrefixSummaryRequest | null {
	// 1. A published capture from the session's current model.
	const captured = deps.lastRequest?.();
	if (!captured || captured.modelId !== deps.modelId) return null;
	// 2. The engine would apply the retention the captured request used.
	if (deps.cacheRetention?.() !== captured.retention) return null;
	// 3. The engine would apply the thinking level the captured request used.
	const level = deps.engine.level;
	if (level !== captured.level) return null;
	// 4. Pi says a replay with the options the engine would send leaves the
	// cache entry usable. The engine sends no reasoning when the level is off.
	const reasoning = level === "off" ? undefined : level;
	if (!isCacheWarmingReplayable(captured.model, { ...captured.options, reasoning })) return null;
	// 5. More than ten seconds of the cache lifetime remain.
	if (now >= captured.expiresAt - PREFIX_CACHE_MARGIN_MS) return null;
	// 6. Pi has prices for the model.
	if (!evaluateCacheWarming(captured.model, tokensBefore, "idle").economicsAvailable) return null;

	// 7. The record's last projected assistant message is the captured reply.
	const projection = toLlmMessages(messages as readonly AgentMessage[]);
	let lastAssistant = -1;
	for (let i = projection.length - 1; i >= 0; i--) {
		if (projection[i]!.role === "assistant") {
			lastAssistant = i;
			break;
		}
	}
	if (lastAssistant === -1) return null;
	if (!isCapturedReply(projection[lastAssistant] as AssistantMessage, captured.reply)) return null;
	// 8. After its leading system message, the captured request equals the
	// projection before that reply, message for message. The record never
	// stores the agent's leading system message.
	const sent = captured.context.messages;
	const conversation = sent[0]?.role === "system" ? sent.slice(1) : sent;
	if (conversation.length !== lastAssistant) return null;
	if (!conversation.every((message, i) => sameData(message, projection[i]))) return null;
	// 9. The provider can still find the captured entry from the new
	// breakpoint on the instruction.
	const suffix = projection.slice(lastAssistant);
	if (suffix.reduce((count, message) => count + blockCount(message), 1) > PREFIX_SUFFIX_BLOCK_LIMIT) return null;

	const instructionMessage: Message = { role: "user", content: [{ type: "text", text: instruction }], timestamp: now };
	return {
		model: captured.model,
		context: normalizeContext({ messages: [...sent, ...suffix, instructionMessage] }),
		options: captured.options,
	};
}

/** Does the text hold every summary heading on its own line, in order, each
 * followed by non-blank content before the next heading or the end? */
function hasSummarySections(text: string): boolean {
	const lines = text.split("\n");
	let next = 0;
	for (const [index, heading] of SUMMARY_HEADINGS.entries()) {
		const at = lines.findIndex((line, i) => i >= next && line.trimEnd() === heading);
		if (at === -1) return false;
		// The previous section needs content between its heading and this one.
		if (index > 0 && !lines.slice(next, at).some((line) => line.trim())) return false;
		next = at + 1;
	}
	return lines.slice(next).some((line) => line.trim());
}

/** The summary in a prefix reply, or null when the reply is unusable: an
 * error, abort or output-limit stop, a tool call, or text without the four
 * section headings in order, each followed by content. */
function prefixSummaryText(reply: AssistantMessage): string | null {
	if (reply.stopReason === "error" || reply.stopReason === "aborted" || reply.stopReason === "length") return null;
	if (reply.content.some((block) => block.type === "toolCall")) return null;
	const text = reply.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map((block) => block.text)
		.join("");
	return hasSummarySections(text) ? text : null;
}

/** Does the usage report any token count above zero? */
function reportsTokens(usage: Usage | undefined): boolean {
	return !!usage && (usage.input > 0 || usage.output > 0 || usage.cacheRead > 0 || usage.cacheWrite > 0);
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

	let announced = false;
	try {
		// One usage entry per billed call, in call order.
		const billed: Usage[] = [];
		let summary: string | null = null;
		const now = (deps.now ?? Date.now)();
		const request = prefixSummaryRequest(deps, messages, tokensBefore, buildPrefixCompactionInstruction({ planTreeText, kind: deps.kind }), now);
		// Nothing is summarised, so no running status is announced.
		if (!request && deps.requirePrefix) return;
		emit("compaction-changed", { chatId, running: true });
		announced = true;
		if (request) {
			// One attempt per capture: whatever the outcome, a later compaction
			// cannot send the same request again.
			clearLastRequest(chatId);
			let reply: AssistantMessage | null = null;
			try {
				reply = await (deps.summarizePrefix ?? streamPrefixSummary)(request, deps.engine);
			} catch (err) {
				console.warn(`[chat ${chatId}] prefix compaction summary failed; summarising as text:`, err);
			}
			if (reply) {
				// A reply that reports any tokens is a billed step, whatever its
				// stop reason.
				if (reportsTokens(reply.usage)) billed.push(reply.usage);
				if (!(reply.usage?.cacheRead > 0)) console.warn(`[chat ${chatId}] prefix compaction summary read no cached tokens; the provider missed the cache`);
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
		if (announced) emit("compaction-changed", { chatId, running: false });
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

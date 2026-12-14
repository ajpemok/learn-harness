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
 * ruling). When the `compaction.prefixSummary` setting is on (idle
 * compaction always) and the conversation's prompt cache is still warm, the
 * summary request is the conversation's last request plus the messages since
 * and one instruction, so the provider reads the cached prefix. Otherwise, or
 * when that reply is unusable, a size-triggered compaction has the zero-tool
 * one-shot sub-agent summarise the span as text without requesting caching.
 * Idle compaction sends the prefix request only, so it sends one request at
 * most. Usage lands in the chat's append-only turns log (the money channel)
 * keyed by the marker's id; a compaction that saves no marker records its
 * billed calls as a compaction-attempt entry.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { fromMarkdown } from "mdast-util-from-markdown";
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
	INTERRUPTED_TEXT,
	newCompactionMarker,
	planTreeToText,
	pluginQuestionCallsOf,
	questionCallsOf,
	QUESTION_WAITING_TEXT,
	serializeForSummary,
	SUMMARY_HEADINGS,
	toLlmMessages,
	type CallUsage,
	type CompactionDetails,
	type ChatRecord,
	type LhMessage,
	type LhMarkerMessage,
} from "../core/index.ts";
import { emit } from "../core/events.ts";
import type { ChatStore } from "../core/ports.ts";
import type { PiEngine } from "../agent/models.ts";
import { runSubagent } from "../agent/subagents/pi-run.ts";
import { clearLastRequest, credentialFingerprint, monotonicNow, resolveRetention, type LastRequest } from "./last-request.ts";
import { serverIsShuttingDown } from "./shutdown.ts";
import { ANTIGRAVITY_PROVIDER } from "../agent/antigravity/constants.ts";
import { isTurnRunning } from "./turn-liveness.ts";

/** The summarizer's system prompt — server-owned operational framing,
 *  not model-facing doctrine (buildCompactionPrompt carries the shape). */
const SUMMARIZER_SYSTEM_PROMPT =
	"You summarise transcript spans from tutoring sessions. You receive the transcript span to summarise and write exactly the summary the instructions demand — nothing else, no preamble, no commentary about the task.";

/** The one-shot text summary call: zero tools, one turn, text out. The
 *  engine is the conversation's model with caching turned off
 *  (`textSummaryEngine`). A call that fails after the provider reported
 *  usage throws a `SummaryFailedError` carrying it. Injectable for tests. */
export type Summarizer = (prompt: string, engine: PiEngine) => Promise<{ summary: string; usage: Usage }>;

/** A text summary call that failed after the provider reported its usage. */
export class SummaryFailedError extends Error {
	constructor(message: string, readonly usage: Usage) {
		super(message);
		this.name = "SummaryFailedError";
	}
}

/** A summary request built on the conversation's last request. */
export interface PrefixSummaryRequest {
	model: Model<Api>;
	context: LastRequest["context"];
	options: LastRequest["options"];
	/** Aborts the request when its deadline (PREFIX_SUMMARY_DEADLINE_MS)
	 *  passes. */
	signal: AbortSignal;
}

/** Send a prefix summary request and return the final assistant message.
 *  The engine is the conversation-preference engine. Injectable for tests. */
export type PrefixSummarizer = (request: PrefixSummaryRequest, engine: PiEngine) => Promise<AssistantMessage>;

/** The production prefix summarizer: one provider request through the
 *  engine's stream function. No agent loop runs, so no tool executes. */
async function streamPrefixSummary(request: PrefixSummaryRequest, engine: PiEngine): Promise<AssistantMessage> {
	return engine.streamFn(request.model, request.context, { ...request.options, signal: request.signal }).result();
}

/** The production text summarizer over the sub-agent seam. The runner
 * reports a call's usage through `onUsage` before it throws on that call's
 * error, so a failure after the provider reported tokens throws a
 * `SummaryFailedError` carrying them. */
export async function subagentSummarizer(prompt: string, engine: PiEngine): Promise<{ summary: string; usage: Usage }> {
	let usage: Usage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const run = runSubagent([], {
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
	let result: Awaited<typeof run>;
	try {
		result = await run;
	} catch (err) {
		if (reportsTokens(usage)) throw new SummaryFailedError(err instanceof Error ? err.message : String(err), usage);
		throw err;
	}
	const { text, newMessages } = result;
	// A provider-declared incomplete response is not a usable checkpoint,
	// even when it contains nonempty text. Match Pi's compaction failure
	// semantics: leave the existing history and prior summary untouched.
	// The call was still billed, so the error carries its usage.
	if (newMessages.some((message) => message.role === "assistant" && message.stopReason === "length")) {
		throw new SummaryFailedError("Compaction summary hit the output limit and is incomplete", usage);
	}
	// A blank summary is returned with its usage; the service rejects it.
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
	 *  only when it resolves (`resolveRetention`) to the retention the
	 *  captured request used. */
	cacheRetention?: () => CacheRetention | undefined;
	/** The chat's published conversation request (last-request.ts). */
	lastRequest?: () => LastRequest | undefined;
	/** The monotonic clock for the cache lifetime check (tests); default
	 *  performance.now, the capture's clock. */
	now?: () => number;
	/** The `compaction.prefixSummary` setting. A size-triggered compaction
	 *  tries the prefix summary request only when it is true. */
	prefixSummary?: boolean;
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
	/** Summarise only on the prefix summary request (idle compaction),
	 *  whatever `prefixSummary` says. Nothing is sent when the request
	 *  cannot be built, and the text summary call is never sent: an
	 *  unusable, failed, timed-out or aborted prefix reply ends the
	 *  compaction without a marker. */
	requirePrefix?: boolean;
}

// ─── the prefix summary request ─────────────────────────────────────────────

/** The prefix path needs this much of the cache lifetime left. */
const PREFIX_CACHE_MARGIN_MS = 10_000;

/** The prefix summary request is aborted when it has not finished after
 * this long. */
export const PREFIX_SUMMARY_DEADLINE_MS = 180_000;

/** The most content blocks the replay may add after the captured request.
 * Anthropic finds an earlier cache entry by looking back about 20 block
 * positions from a cache breakpoint. The replay moves the message breakpoint
 * from the end of the captured request to the instruction, so the captured
 * request's end must sit within that lookback. The count (`suffixBlocks`)
 * covers the projected messages from the last assistant message onward plus
 * the instruction, counted high for the blocks Pi's conversion adds. */
export const PREFIX_SUFFIX_BLOCK_LIMIT = 12;

/** The share of the captured prompt a prefix reply or a refresh must read
 * from the cache. Below it, the provider missed part of the cached prefix. */
export const CACHE_READ_MIN_SHARE = 0.9;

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

/** The content blocks of a message; string content is one text block. */
function blocksOf(message: Message): readonly { type: string }[] {
	return typeof message.content === "string" ? [{ type: "text" }] : message.content;
}

/** The blocks a message counts toward PREFIX_SUFFIX_BLOCK_LIMIT. Pi wraps a
 * tool result in a block of its own and may move each image out of it, so a
 * tool result counts one for its wrapper, one per content block and one more
 * per image block. Every other message counts its content blocks. */
function suffixBlocks(message: Message): number {
	const blocks = blocksOf(message);
	if (message.role !== "toolResult") return blocks.length;
	return 1 + blocks.length + blocks.filter((block) => block.type === "image").length;
}

/** Does any message hold an image block, tool results included? */
function hasImage(messages: readonly Message[]): boolean {
	return messages.some((message) => message.role !== "system" && blocksOf(message).some((block) => block.type === "image"));
}

/** The ids of the question calls in the record's last assistant message that
 * are still waiting for the learner, by the pending-question rules for
 * builtin and plugin questions. */
function waitingCallIds(messages: readonly LhMessage[]): Set<string> {
	const last = messages.findLast((message) => message.role === "assistant");
	if (!last) return new Set();
	return new Set([
		...questionCallsOf(messages)
			.filter((call) => call.status === "answerable" && call.messageId === last.id)
			.map((call) => call.toolCallId),
		...pluginQuestionCallsOf(messages)
			.filter((call) => call.status === "answerable" && call.occurrence.messageId === last.id)
			.map((call) => call.occurrence.toolCallId),
	]);
}

/** The suffix with the interrupted result toLlmMessages supplies for each
 * waiting question call replaced by QUESTION_WAITING_TEXT. Those results
 * follow the last assistant message (suffix[0]) directly. */
function withWaitingQuestions(suffix: readonly Message[], waiting: ReadonlySet<string>): Message[] {
	const out = [...suffix];
	for (let i = 1; i < out.length; i++) {
		const message = out[i]!;
		if (message.role !== "toolResult") break;
		if (!waiting.has(message.toolCallId) || message.isError) continue;
		if (!sameData(message.content, [{ type: "text", text: INTERRUPTED_TEXT }])) continue;
		out[i] = { ...message, content: [{ type: "text", text: QUESTION_WAITING_TEXT }] };
	}
	return out;
}

/** Build the prefix summary request, with the prompt size of the captured
 * reply, or return null when the text path must run instead. Every numbered
 * condition must hold. */
function prefixSummaryRequest(
	deps: CompactionDeps,
	messages: readonly LhMessage[],
	tokensBefore: number,
	instruction: string,
	now: number,
	signal: AbortSignal,
	credential: string | undefined,
): { request: PrefixSummaryRequest; capturedPromptTokens: number } | null {
	// 1. A published capture from the session's current model.
	const captured = deps.lastRequest?.();
	if (!captured || captured.modelId !== deps.modelId) return null;
	// 2. The engine would apply the retention the captured request used. An
	// unset setting resolves as Pi resolves it.
	if (resolveRetention(deps.cacheRetention?.()) !== captured.retention) return null;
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
	// breakpoint on the instruction, which counts one block.
	const suffix = withWaitingQuestions(projection.slice(lastAssistant), waitingCallIds(messages));
	if (suffix.reduce((count, message) => count + suffixBlocks(message), 1) > PREFIX_SUFFIX_BLOCK_LIMIT) return null;
	// 10. The suffix does not add the request's first image block.
	if (!hasImage(sent) && hasImage(suffix)) return null;
	// 11. The credential Pi resolves now is the one the captured request used.
	// The caller computed it before reading the capture, and clears a capture
	// that fails this condition.
	if (credential === undefined || credential !== captured.credential) return null;

	const instructionMessage: Message = { role: "user", content: [{ type: "text", text: instruction }], timestamp: Date.now() };
	return {
		request: {
			model: captured.model,
			context: normalizeContext({ messages: [...sent, ...suffix, instructionMessage] }),
			options: captured.options,
			signal,
		},
		capturedPromptTokens: promptTokensOf(captured.reply.usage),
	};
}

/** The text a Markdown node holds: its own value and its children's. */
function nodeText(node: object): string {
	const { value, children } = node as { value?: unknown; children?: readonly object[] };
	return (typeof value === "string" ? value : "") + (children ?? []).map(nodeText).join("");
}

/** The readable text a Markdown node holds: the values of its text, inline
 * code and code block nodes. Raw HTML, HTML comments included, holds none. */
function readableText(node: object): string {
	const { type, value, children } = node as { type?: unknown; value?: unknown; children?: readonly object[] };
	if (type === "text" || type === "inlineCode" || type === "code") return typeof value === "string" ? value : "";
	return (children ?? []).map(readableText).join("");
}

/** A heading's text with each typographic apostrophe (U+2019) read as `'`. */
function headingTitle(node: object): string {
	return nodeText(node).replaceAll("’", "'");
}

/** The summary headings' text without the `## ` marker. */
const SUMMARY_HEADING_TITLES = SUMMARY_HEADINGS.map((heading) => heading.replace(/^## /, ""));

/** Does the Markdown document hold the four summary sections? The parser
 * reads the text as CommonMark. The document's first node must be the first
 * required heading; its root-level level-2 headings must be exactly the four
 * required ones, in order; and each section must hold a node with non-blank
 * readable text after its heading. A heading inside a code block or a block
 * quote is not a root-level heading, an empty code block holds no text, and
 * an HTML comment is not readable text. */
function hasSummarySections(text: string): boolean {
	const nodes = fromMarkdown(text).children;
	const first = nodes[0];
	if (!first || first.type !== "heading" || first.depth !== 2 || headingTitle(first) !== SUMMARY_HEADING_TITLES[0]) return false;
	const headings = nodes.flatMap((node, i) => (node.type === "heading" && node.depth === 2 ? [i] : []));
	if (headings.length !== SUMMARY_HEADING_TITLES.length) return false;
	if (headings.some((at, k) => headingTitle(nodes[at]!) !== SUMMARY_HEADING_TITLES[k])) return false;
	return headings.every((at, k) =>
		nodes.slice(at + 1, headings[k + 1] ?? nodes.length).some((node) => readableText(node).trim() !== ""),
	);
}

/** The summary in a prefix reply, or null when the reply is unusable: an
 * error, abort or output-limit stop, a tool call, or text that fails
 * `hasSummarySections`. */
function prefixSummaryText(reply: AssistantMessage): string | null {
	if (reply.stopReason === "error" || reply.stopReason === "aborted" || reply.stopReason === "length") return null;
	if (reply.content.some((block) => block.type === "toolCall")) return null;
	const text = reply.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map((block) => block.text)
		.join("");
	return hasSummarySections(text) ? text : null;
}

/** The prompt size of a reply: fresh input plus cache reads and writes. */
export function promptTokensOf(usage: Usage | undefined): number {
	return (usage?.input ?? 0) + (usage?.cacheRead ?? 0) + (usage?.cacheWrite ?? 0);
}

/** Does the usage report any token count above zero? */
export function reportsTokens(usage: Usage | undefined): boolean {
	return !!usage && (usage.input > 0 || usage.output > 0 || usage.cacheRead > 0 || usage.cacheWrite > 0);
}

/** Pi usage as one recorded call. */
export function callUsage(usage: Usage): CallUsage {
	return {
		inputTokens: usage.input,
		outputTokens: usage.output,
		cacheReadTokens: usage.cacheRead,
		cacheWriteTokens: usage.cacheWrite,
		cacheWrite1hTokens: usage.cacheWrite1h ?? 0,
		reasoningTokens: usage.reasoning ?? 0,
	};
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
	// The fingerprint of the credential Pi resolves now, for the prefix
	// path's credential condition. It is computed first, so no await
	// separates the turn check below from starting the summary.
	const tryPrefix = !!(deps.requirePrefix || deps.prefixSummary);
	const credential = tryPrefix ? await credentialFingerprint(deps.engine.model.provider) : undefined;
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
	let prompt: string;
	let planTreeText: string | null;
	try {
		const spanText = serializeForSummary(summaryMessages);
		const fullSpan = priorSummary ? `[SYSTEM NOTE — prior compaction summary, still authoritative where not superseded]\n${priorSummary}\n\n${spanText}` : spanText;

		planTreeText = planTreeToText(record.tree, messages);
		prompt = buildCompactionPrompt({
			spanText: fullSpan,
			planTreeText,
			kind: deps.kind,
		});
	} catch (err) {
		console.error(`[chat ${chatId}] compaction failed:`, err);
		return;
	}

	let announced = false;
	// One usage entry per billed call, in call order.
	const billed: Usage[] = [];
	let saved = false;
	const deadline = new AbortController();
	let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
	try {
		let summary: string | null = null;
		const now = (deps.now ?? monotonicNow)();
		// A capture made under another credential, or with the credential now
		// unknown, is never replayed: forget it.
		const captured = tryPrefix ? deps.lastRequest?.() : undefined;
		if (captured && (credential === undefined || credential !== captured.credential)) clearLastRequest(chatId, captured.generation);
		// A size-triggered compaction tries the cached prefix only when the
		// setting allows it; idle compaction always does.
		const built = tryPrefix
			? prefixSummaryRequest(deps, messages, tokensBefore, buildPrefixCompactionInstruction({ planTreeText, kind: deps.kind }), now, deadline.signal, credential)
			: null;
		// Nothing is summarised, so no running status is announced.
		if (!built && deps.requirePrefix) return;
		// Idle compaction sends nothing once the server drains. No await
		// separates this check from sending the prefix request below.
		if (deps.requirePrefix && serverIsShuttingDown()) return;
		emit("compaction-changed", { chatId, running: true });
		announced = true;
		if (built) {
			// One attempt per capture: whatever the outcome, a later compaction
			// cannot send the same request again.
			clearLastRequest(chatId);
			let reply: AssistantMessage | null = null;
			deadlineTimer = setTimeout(() => deadline.abort(), PREFIX_SUMMARY_DEADLINE_MS);
			try {
				reply = await (deps.summarizePrefix ?? streamPrefixSummary)(built.request, deps.engine);
			} catch (err) {
				console.warn(`[chat ${chatId}] prefix compaction summary failed:`, err);
			} finally {
				clearTimeout(deadlineTimer);
			}
			const served = reply?.responseModel;
			if (reply && served !== undefined && served !== built.request.model.id) {
				// Another model served the request: the reply is unusable, and its
				// usage is that model's, recorded as an attempt of its own.
				console.warn(`[chat ${chatId}] prefix compaction summary was served by ${served} instead of ${built.request.model.id}; the reply is not used`);
				recordAttempt(deps, chatId, [reply.usage], `${built.request.model.provider}:${served}`);
			} else if (reply) {
				// A reply that reports any tokens is a billed step, whatever its
				// stop reason.
				if (reportsTokens(reply.usage)) billed.push(reply.usage);
				// Positive cache reads do not prove a full hit: the reply must
				// read most of the captured prompt.
				const cacheRead = reply.usage?.cacheRead ?? 0;
				if (cacheRead < CACHE_READ_MIN_SHARE * built.capturedPromptTokens) {
					console.warn(`[chat ${chatId}] prefix compaction summary read ${cacheRead} cached tokens of the ${built.capturedPromptTokens}-token captured prompt; the provider missed part of the cache`);
				}
				summary = prefixSummaryText(reply);
			}
			// Idle compaction sends one request at most: without a usable
			// prefix reply it ends here, and the finally block records any
			// reported usage as an attempt.
			if (summary === null && deps.requirePrefix) return;
		}
		if (summary === null) {
			const summarize = deps.summarize ?? subagentSummarizer;
			try {
				const text = await summarize(prompt, deps.textSummaryEngine);
				billed.push(text.usage);
				summary = text.summary;
			} catch (err) {
				if (err instanceof SummaryFailedError) billed.push(err.usage);
				throw err;
			}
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
		saved = true;
		// The next conversation request starts from the summary, so the
		// captured request no longer describes it.
		clearLastRequest(chatId);
		// The money channel: the summary is a real model call on the
		// session's own engine — its usage keys to the marker (provenance:
		// the transcript shows the compaction divider at the marker). A call
		// that reported no tokens is not a step, and with no step there is no
		// entry.
		const steps = billed.filter(reportsTokens);
		if (steps.length) {
			deps.chatStore.appendTurnUsage(chatId, {
				id: crypto.randomUUID(),
				messageId: marker.id,
				at: details.at,
				model: deps.modelId,
				steps: steps.map(callUsage),
			});
		}
		// Notify-then-fetch: the record gained the marker (the client's
		// dividers appear) and the status event ends the send gate.
		emit("record-changed", { chatId });
	} catch (err) {
		// A failed compaction leaves the record untouched — the next
		// turn-start gate retries (the same self-healing law as the
		// extraction trigger).
		console.error(`[chat ${chatId}] compaction failed:`, err);
	} finally {
		clearTimeout(deadlineTimer);
		if (!saved) recordAttempt(deps, chatId, billed);
		if (announced) emit("compaction-changed", { chatId, running: false });
	}
}

/** Record billed calls as one compaction-attempt entry keyed to the saved
 * record's last assistant message, under `model` (default: the engine's).
 * Used for a compaction that saved no marker, and for a prefix reply another
 * model served. Only calls that reported a token count above zero are steps;
 * with none, nothing is recorded. */
function recordAttempt(deps: CompactionDeps, chatId: string, billed: readonly Usage[], model = deps.modelId): void {
	const steps = billed.filter(reportsTokens);
	if (!steps.length) return;
	try {
		const replied = deps.chatStore.getChat(chatId)?.messages.findLast((message) => message.role === "assistant");
		if (!replied) return;
		deps.chatStore.appendTurnUsage(chatId, {
			id: crypto.randomUUID(),
			kind: "compaction-attempt",
			messageId: replied.id,
			at: new Date().toISOString(),
			model,
			steps: steps.map(callUsage),
		});
		emit("record-changed", { chatId });
	} catch (err) {
		console.error(`[chat ${chatId}] compaction attempt usage was not recorded:`, err);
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
	// AGY owns its native history and compaction. Preserve the structural
	// wait above, but never generate a host summary or cut for this route.
	if (deps.engine.model.provider === ANTIGRAVITY_PROVIDER || deps.canStart?.() === false) return;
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
	if (!deps || deps.engine.model.provider === ANTIGRAVITY_PROVIDER || deps.canStart?.() === false) return;
	const record = deps.chatStore.getChat(chatId);
	if (!record) return;
	if (projectedContextTokens(record.messages, deps.systemPromptTokens, deps.includeReasoning ? deps.engine.model : undefined) <= deps.thresholdTokens) return;
	const run = compact(deps, chatId);
	state().inFlight.set(chatId, run);
	void run.finally(() => {
		if (state().inFlight.get(chatId) === run) state().inFlight.delete(chatId);
	});
}

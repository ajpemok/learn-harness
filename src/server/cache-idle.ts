/**
 * The idle cache policy. A provider prompt cache entry expires a fixed time
 * after its last use. Shortly before the chat's captured request
 * (last-request.ts) expires, while the session is idle, this manager does at
 * most one of two optional things, both off by default:
 *
 *   - WARM: replay the captured request with a one-token output cap so the
 *     provider refreshes the entry, for up to the warm window after the last
 *     real turn request.
 *   - COMPACT: summarise the session on the cached prefix while the entry is
 *     still alive, so a later cold resume starts from a small context.
 *
 * With both on, a session is warmed until the window ends, then compacted
 * once. A request that misses the cache is billed as a cache write of the
 * whole context, so whenever a check cannot show the entry is there, the
 * manager does nothing. A refresh that reads less than 90% of the captured
 * prompt from the cache counts as a miss.
 *
 * Timing uses the capture's monotonic clock (`performance.now()`), so a wall
 * clock change cannot move a timer or extend the warm window.
 *
 * One record per chat holds its timer, the dispatch time of the last real
 * turn request and the abort controller of a refresh in flight. chat-handler
 * schedules at turn settle and cancels when a turn's input is accepted;
 * session deletion cancels; server shutdown clears every record. A refresh
 * never overlaps a turn or a compaction for the same chat: the timer checks
 * both before it sends anything, a new turn aborts a refresh in flight, and
 * nothing is scheduled after an idle compaction starts.
 */

import {
	evaluateCacheWarming,
	getCacheWarmingDelayMs,
	getCacheWarmingRequestOptions,
	isCacheWarmingReplayable,
	type AssistantMessage,
	type CacheRetention,
	type Usage,
} from "@earendil-works/pi-ai";
import type { PiEngine, ResolvedModelSpec } from "../agent/models.ts";
import { emit } from "../core/events.ts";
import type { ChatStore } from "../core/ports.ts";
import type { CacheWarmingSettings, CompactionSettings } from "../core/settings.ts";
import {
	CACHE_READ_MIN_SHARE,
	callUsage,
	compactionInFlight,
	kickCompaction,
	projectedContextTokens,
	promptTokensOf,
	reportsTokens,
	type CompactionDeps,
} from "./compaction.ts";
import { connectedWindows } from "./events-stream.ts";
import { clearLastRequest, lastRequestOf, monotonicNow, refreshLastRequest, resolveRetention, type LastRequest } from "./last-request.ts";
import { onServerShutdown } from "./shutdown.ts";
import { isTurnRunning } from "./turn-liveness.ts";

/** The clock and timers the manager uses. Tests inject their own. */
export interface IdleClock {
	/** The monotonic clock the capture uses (last-request.ts). */
	now(): number;
	/** Run `check` after `delayMs`; `check` resolves when the check is done. */
	setTimer(check: () => Promise<void>, delayMs: number): unknown;
	clearTimer(timer: unknown): void;
}

/** Real time. Timers are unref'd so a pending check never keeps the
 *  process alive. */
const systemClock: IdleClock = {
	now: monotonicNow,
	setTimer: (check, delayMs) => {
		const timer = setTimeout(() => void check(), delayMs);
		timer.unref?.();
		return timer;
	},
	clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

/** What the manager needs from its host. chat-handler wires the production
 *  versions; tests inject fakes. */
export interface CacheIdleHost {
	chatStore: ChatStore;
	/** The chat's conversation spec, resolved fresh; null when it no longer
	 *  resolves. */
	conversationSpec(chatId: string): ResolvedModelSpec | null;
	/** Fresh background-use consent for the provider. */
	backgroundAllowed(provider: string): boolean;
	/** The conversation engine built as the settle kick builds it. Throws
	 *  when the model is unavailable. */
	engineFor(spec: ResolvedModelSpec): PiEngine;
	/** The cache retention that engine applies now. */
	cacheRetention(): CacheRetention | undefined;
	/** The warming and compaction settings, read fresh. */
	settings(): { cacheWarming: Required<CacheWarmingSettings>; compaction: Required<CompactionSettings> };
	/** The compaction dependencies the settle kick builds, or null. */
	compactionDeps(chatId: string): CompactionDeps | null;
	/** Default: real time with unref'd timers. */
	clock?: IdleClock;
}

interface IdleState {
	host: CacheIdleHost;
	clock: IdleClock;
	/** Send time of the last real turn request on the monotonic clock. The
	 *  warm window runs from it. */
	turnSentAt: number;
	timer?: unknown;
	/** The refresh in flight. */
	refresh?: AbortController;
}

// Next route handlers can load separate module instances, so the records
// live on globalThis (the registry pattern of compaction.ts).
const g = globalThis as typeof globalThis & { __lhCacheIdle?: Map<string, IdleState> };
function chats(): Map<string, IdleState> {
	if (!g.__lhCacheIdle) {
		g.__lhCacheIdle = new Map();
		onServerShutdown(cancelAllCacheIdle);
	}
	return g.__lhCacheIdle;
}

/** Clear the record's timer, abort its refresh and forget it. */
function release(chatId: string, state: IdleState): void {
	if (state.timer !== undefined) state.clock.clearTimer(state.timer);
	state.timer = undefined;
	state.refresh?.abort();
	state.refresh = undefined;
	if (chats().get(chatId) === state) chats().delete(chatId);
}

/** Does the chat have an idle timer or a refresh in flight? */
export function cacheIdlePending(chatId: string): boolean {
	return chats().has(chatId);
}

/** Clear the chat's timer and abort its refresh in flight. Called when a
 *  turn's input is accepted and when the session is deleted. */
export function cancelCacheIdle(chatId: string): void {
	const state = chats().get(chatId);
	if (state) release(chatId, state);
}

/** Clear every timer and abort every refresh (server shutdown). */
export function cancelAllCacheIdle(): void {
	for (const [chatId, state] of [...chats()]) release(chatId, state);
}

/** Time the chat's idle check for just before its captured request's cache
 *  entry expires. Called at the tail of turn settle. With no captured
 *  request, the chat's record is cleared. */
export function scheduleCacheIdle(chatId: string, host: CacheIdleHost): void {
	cancelCacheIdle(chatId);
	const clock = host.clock ?? systemClock;
	const entry = lastRequestOf(chatId, clock.now());
	if (!entry) return;
	const state: IdleState = { host, clock, turnSentAt: entry.sentAt };
	chats().set(chatId, state);
	arm(chatId, state, entry);
}

/** Set the record's timer for Pi's refresh moment of the entry: 90% of its
 *  lifetime, at least ten seconds before expiry. When that moment has
 *  passed, set no timer and forget the record. */
function arm(chatId: string, state: IdleState, entry: LastRequest): void {
	const delay = getCacheWarmingDelayMs(entry.lifetimeMs);
	const wait = delay === undefined ? 0 : entry.sentAt + delay - state.clock.now();
	if (wait <= 0) {
		release(chatId, state);
		return;
	}
	state.timer = state.clock.setTimer(() => check(chatId, state), wait);
}

/** The timer's check. Any unexpected failure forgets the record. */
async function check(chatId: string, state: IdleState): Promise<void> {
	state.timer = undefined;
	if (chats().get(chatId) !== state) return;
	try {
		await decide(chatId, state);
	} catch (err) {
		console.error(`[chat ${chatId}] idle cache check failed:`, err);
		release(chatId, state);
	}
}

/** Warm, compact or stop, in the policy's order. "Stop" forgets the record
 *  and sets no further timer. */
async function decide(chatId: string, state: IdleState): Promise<void> {
	const { host, clock } = state;
	const stop = () => release(chatId, state);
	const now = clock.now();
	// 1. No captured request is alive.
	const entry = lastRequestOf(chatId, now);
	if (!entry) return stop();
	// 2. A turn or a compaction owns the chat; the next settle schedules again.
	if (isTurnRunning(chatId) || compactionInFlight(chatId)) return stop();
	// 3. No window is open, so nobody is about to resume.
	if (connectedWindows() === 0) return stop();
	// 4. The conversation still resolves to the captured model and may run
	// in the background.
	const spec = host.conversationSpec(chatId);
	if (!spec || !host.backgroundAllowed(spec.provider)) return stop();
	let engine: PiEngine;
	try {
		engine = host.engineFor(spec);
	} catch {
		return stop();
	}
	if (`${engine.model.provider}:${engine.model.id}` !== entry.modelId) return stop();
	// 5. Settings are read fresh.
	const settings = host.settings();
	// 6. Warm.
	if (warmable(state, entry, engine, settings.cacheWarming, now)) return refresh(chatId, state, entry, engine);
	stop();
	// 7. Compact once; nothing is scheduled after it.
	if (settings.compaction.idleCompaction) compactIdle(chatId, host, settings.compaction.idleThresholdTokens);
	// 8. Otherwise nothing.
}

/** Does every warming precondition hold? */
function warmable(state: IdleState, entry: LastRequest, engine: PiEngine, warming: Required<CacheWarmingSettings>, now: number): boolean {
	if (!warming.enabled) return false;
	if (now - state.turnSentAt >= warming.windowMinutes * 60_000) return false;
	// An unset setting resolves as Pi resolves it.
	if (resolveRetention(state.host.cacheRetention()) !== entry.retention) return false;
	if (engine.level !== entry.level) return false;
	// The engine sends no reasoning when the level is off.
	const reasoning = engine.level === "off" ? undefined : engine.level;
	if (!isCacheWarmingReplayable(entry.model, { ...entry.options, reasoning })) return false;
	return evaluateCacheWarming(entry.model, promptTokensOf(entry.reply.usage), "idle").economicsAvailable;
}

/** Send one refresh and act on its reply. */
async function refresh(chatId: string, state: IdleState, entry: LastRequest, engine: PiEngine): Promise<void> {
	const controller = new AbortController();
	state.refresh = controller;
	const sentAt = state.clock.now();
	const dispatchedAt = Date.now();
	let reply: AssistantMessage | undefined;
	let failure: unknown;
	try {
		reply = await engine.streamFn(entry.model, entry.context, getCacheWarmingRequestOptions(entry.options ?? {}, controller.signal)).result();
	} catch (err) {
		failure = err;
	}
	if (state.refresh === controller) state.refresh = undefined;
	if (reply && reportsTokens(reply.usage)) recordRefresh(chatId, state, entry, reply.usage);
	// A new turn, a deletion or shutdown aborted the refresh and forgot the
	// record: stop quietly.
	if (controller.signal.aborted || chats().get(chatId) !== state) return;
	const finished = reply && reply.stopReason !== "error" && reply.stopReason !== "aborted";
	// Positive cache reads do not prove a full hit: the refresh must read
	// most of the captured prompt.
	const cacheRead = reply?.usage?.cacheRead ?? 0;
	const promptTokens = promptTokensOf(entry.reply.usage);
	if (finished && cacheRead > 0 && cacheRead >= CACHE_READ_MIN_SHARE * promptTokens) {
		refreshLastRequest(chatId, sentAt, dispatchedAt);
		const refreshed = lastRequestOf(chatId, state.clock.now());
		if (refreshed) arm(chatId, state, refreshed);
		else release(chatId, state);
		return;
	}
	// A miss wrote the context to the cache again at full price, or the
	// request failed: the entry can no longer be shown to be there.
	if (finished) console.warn(`[chat ${chatId}] prompt cache refresh read ${cacheRead} cached tokens of the ${promptTokens}-token captured prompt; idle warming stops until the next turn`);
	else console.warn(`[chat ${chatId}] prompt cache refresh failed; idle warming stops until the next turn`, ...(failure === undefined ? [] : [failure]));
	clearLastRequest(chatId);
	release(chatId, state);
}

/** Record a refresh call's usage as a cache-refresh entry keyed to the
 *  saved record's last assistant message. */
function recordRefresh(chatId: string, state: IdleState, entry: LastRequest, usage: Usage): void {
	const record = state.host.chatStore.getChat(chatId);
	const replied = record?.messages.findLast((message) => (message as { role?: string }).role === "assistant");
	if (!replied) return;
	state.host.chatStore.appendTurnUsage(chatId, {
		id: crypto.randomUUID(),
		kind: "cache-refresh",
		messageId: replied.id,
		at: new Date().toISOString(),
		model: entry.modelId,
		steps: [callUsage(usage)],
	});
	emit("record-changed", { chatId });
}

/** Start one compaction through the settle kick's machinery when the
 *  projected context is above the idle threshold. It summarises only on the
 *  cached prefix (requirePrefix), and it joins the same in-flight registry,
 *  so the next turn-start gate awaits it. */
function compactIdle(chatId: string, host: CacheIdleHost, idleThresholdTokens: number): void {
	const deps = host.compactionDeps(chatId);
	const record = deps?.chatStore.getChat(chatId);
	if (!deps || !record) return;
	const model = deps.includeReasoning ? deps.engine.model : undefined;
	if (projectedContextTokens(record.messages, deps.systemPromptTokens, model) <= idleThresholdTokens) return;
	const idleDeps: CompactionDeps = { ...deps, thresholdTokens: Math.min(idleThresholdTokens, deps.thresholdTokens), requirePrefix: true };
	kickCompaction(() => idleDeps, chatId);
}

/**
 * The idle cache policy. A provider prompt cache entry expires a fixed time
 * after its last use. Shortly before the chat's captured request
 * (last-request.ts) expires, while the session is idle, this manager does at
 * most one of two optional things, both off by default:
 *
 *   - WARM: replay the captured request with a one-token output cap so the
 *     provider refreshes the entry, for up to the warm window after the last
 *     real conversation request (the capture's `requestSentAt`; a refresh
 *     never moves it).
 *   - COMPACT: summarise the session on the cached prefix while the entry is
 *     still alive, so a later cold resume starts from a small context. It
 *     sends one request at most (compaction.ts, `requirePrefix`).
 *
 * With both on, a session is warmed until the window ends, then compacted
 * once. A request that misses the cache is billed as a cache write of the
 * whole context, so whenever a check cannot show the entry is there, the
 * manager does nothing. A refresh that reads less than 90% of the captured
 * prompt from the cache, or that another model served, counts as a miss. A
 * capture made under another credential than the one Pi resolves now is
 * cleared and never replayed.
 *
 * Once the check finds a live capture, it reads the two switches before the
 * credential lookup, the chat reread and the engine build. With both off it
 * stops, and it also clears the capture when `compaction.prefixSummary` is
 * off.
 *
 * Timing uses the capture's monotonic clock (`performance.now()`), so a wall
 * clock change cannot move a timer or extend the warm window.
 *
 * One record per chat holds its timer and the refresh in flight. chat-handler
 * schedules at turn settle. While it admits a turn's input it holds the chat
 * (`holdCacheIdle`): it waits for a refresh in flight before its compaction
 * gate, and cancels once the turn is admitted, waiting until a refresh in
 * flight has settled before the turn sends anything. Session deletion
 * cancels; server shutdown clears every record. A refresh never overlaps a
 * turn or a compaction for the same chat: immediately before it sends a
 * refresh or starts an idle compaction, the check tests for a running turn,
 * a compaction in flight and a hold, with no await after the test. A timer
 * that fires while the chat is held checks again 5 seconds later. The cancel
 * waits for a refresh in flight, and nothing is scheduled while a turn runs,
 * while the server drains, or after an idle compaction starts.
 *
 * A refresh that has not settled after 60 seconds is aborted and counts as a
 * miss. A wait for a refresh ends 5 seconds after the refresh is aborted,
 * even when its stream has not settled by then.
 *
 * A refresh acts on the capture it replayed. Each capture has a generation
 * number, and a refresh extends the capture, clears it or schedules the next
 * check only while the chat's current capture still has that number.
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
import {
	clearLastRequest,
	credentialFingerprint,
	holdLastRequest,
	lastRequestOf,
	monotonicNow,
	refreshLastRequest,
	resolveRetention,
	type LastRequest,
} from "./last-request.ts";
import { onServerShutdown, serverIsShuttingDown } from "./shutdown.ts";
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

/** A refresh that has not settled after this long is aborted and counts as
 *  a miss. */
export const REFRESH_DEADLINE_MS = 60_000;

/** A wait for an aborted refresh ends this long after the abort. */
export const ABORTED_REFRESH_WAIT_MS = 5_000;

/** A timer that fires while the chat is held checks again after this long. */
export const HELD_RETRY_MS = 5_000;

/** A refresh in flight. */
interface Refresh {
	/** Aborts the refresh when a turn, a deletion, shutdown or the deadline
	 *  forgets the record. */
	controller: AbortController;
	/** Resolves once the refresh has settled and its usage is recorded. */
	settled: Promise<void>;
	/** Resolves `ABORTED_REFRESH_WAIT_MS` after the refresh's request is
	 *  aborted, unless the refresh has settled by then. */
	abandoned: Promise<void>;
}

interface IdleState {
	host: CacheIdleHost;
	clock: IdleClock;
	timer?: unknown;
	refresh?: Refresh;
}

// Next route handlers can load separate module instances, so the records
// live on globalThis (the registry pattern of compaction.ts).
const g = globalThis as typeof globalThis & { __lhCacheIdle?: Map<string, IdleState>; __lhCacheIdleHolds?: Map<string, number> };
function chats(): Map<string, IdleState> {
	if (!g.__lhCacheIdle) {
		g.__lhCacheIdle = new Map();
		onServerShutdown(cancelAllCacheIdle);
	}
	return g.__lhCacheIdle;
}

/** The number of holds taken on each held chat. */
function holds(): Map<string, number> {
	return (g.__lhCacheIdleHolds ??= new Map());
}

/** Hold the chat while a turn's input is admitted: while any hold is taken,
 *  the manager sends no refresh and starts no idle compaction for the chat.
 *  Holds nest. Returns the release; a second call to it does nothing. */
export function holdCacheIdle(chatId: string): () => void {
	holds().set(chatId, (holds().get(chatId) ?? 0) + 1);
	let released = false;
	return () => {
		if (released) return;
		released = true;
		const left = (holds().get(chatId) ?? 1) - 1;
		if (left > 0) holds().set(chatId, left);
		else holds().delete(chatId);
	};
}

/** Does any hold on the chat remain? */
export function cacheIdleHeld(chatId: string): boolean {
	return holds().has(chatId);
}

/** Wait until the refresh has settled, but no longer than
 *  `ABORTED_REFRESH_WAIT_MS` after its request was aborted. */
async function refreshWait(chatId: string, refresh: Refresh): Promise<void> {
	const settled = await Promise.race([refresh.settled.then(() => true), refresh.abandoned.then(() => false)]);
	if (!settled) console.warn(`[chat ${chatId}] an aborted prompt cache refresh had not settled ${ABORTED_REFRESH_WAIT_MS / 1000} seconds after its abort; stopped waiting for it`);
}

/** Clear the record's timer, abort its refresh and forget it. Returns the
 *  aborted refresh, if there was one. */
function release(chatId: string, state: IdleState): Refresh | undefined {
	if (state.timer !== undefined) state.clock.clearTimer(state.timer);
	state.timer = undefined;
	const refresh = state.refresh;
	refresh?.controller.abort();
	state.refresh = undefined;
	if (chats().get(chatId) === state) chats().delete(chatId);
	return refresh;
}

/** Does the chat have an idle timer or a refresh in flight? */
export function cacheIdlePending(chatId: string): boolean {
	return chats().has(chatId);
}

/** Wait until the chat's refresh in flight, if any, has settled and its
 *  usage is recorded (`refreshWait`). The timer stays. Called before the
 *  turn-start compaction gate. */
export function awaitCacheRefresh(chatId: string): Promise<void> {
	const refresh = chats().get(chatId)?.refresh;
	return refresh ? refreshWait(chatId, refresh) : Promise.resolve();
}

/** Clear the chat's timer and abort its refresh in flight. Resolves once that
 *  refresh has settled and its usage is recorded (`refreshWait`). Called
 *  when a turn is admitted and when the session is deleted. */
export function cancelCacheIdle(chatId: string): Promise<void> {
	const state = chats().get(chatId);
	const refresh = state ? release(chatId, state) : undefined;
	return refresh ? refreshWait(chatId, refresh) : Promise.resolve();
}

/** Clear every timer and abort every refresh (server shutdown). */
export function cancelAllCacheIdle(): void {
	for (const [chatId, state] of [...chats()]) release(chatId, state);
}

/** Time the chat's idle check for just before its captured request's cache
 *  entry expires. Called at the tail of turn settle. Does nothing while a
 *  turn runs for the chat or the server drains. With no captured request,
 *  the chat's record is cleared. */
export function scheduleCacheIdle(chatId: string, host: CacheIdleHost): void {
	if (isTurnRunning(chatId) || serverIsShuttingDown()) return;
	void cancelCacheIdle(chatId);
	const clock = host.clock ?? systemClock;
	const entry = lastRequestOf(chatId, clock.now());
	if (!entry) return;
	const state: IdleState = { host, clock };
	chats().set(chatId, state);
	arm(chatId, state, entry);
}

/** Set the record's timer for Pi's refresh moment of the entry: 90% of its
 *  lifetime from its last send, at least ten seconds before expiry. When
 *  that moment has passed, set no timer and forget the record. */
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
	const stop = () => void release(chatId, state);
	// 1. No captured request is alive.
	const captured = lastRequestOf(chatId, clock.now());
	if (!captured) return stop();
	// 2. Warming and idle compaction are both off. This test comes before the
	// credential lookup, the chat reread and the engine build. With the
	// cached-prefix summary also off, nothing reads the capture, so it is
	// cleared.
	// A running turn or compaction may still read the capture, so it stays
	// for them and expires by its own timer.
	const idleOff = (): boolean => {
		const switches = host.settings();
		if (switches.cacheWarming.enabled || switches.compaction.idleCompaction) return false;
		if (!switches.compaction.prefixSummary && !isTurnRunning(chatId) && !compactionInFlight(chatId)) clearLastRequest(chatId, captured.generation);
		return true;
	};
	if (idleOff()) return stop();
	// The credential Pi resolves now. It is computed first, so no await
	// separates the checks below from the refresh.
	const credential = await credentialFingerprint(captured.model.provider);
	// A turn, a deletion or shutdown cancelled the record meanwhile.
	if (chats().get(chatId) !== state) return;
	const now = clock.now();
	const entry = lastRequestOf(chatId, now);
	if (!entry || entry.generation !== captured.generation) return stop();
	// The switches can change during the credential lookup.
	if (idleOff()) return stop();
	// 3. A turn or a compaction owns the chat, or the server drains; the next
	// settle schedules again. A hold is tested immediately before the send
	// below.
	if (isTurnRunning(chatId) || compactionInFlight(chatId) || serverIsShuttingDown()) return stop();
	// 4. No window is open, so nobody is about to resume.
	if (connectedWindows() === 0) return stop();
	// 5. The conversation still resolves to the captured model and may run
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
	// 6. Settings are read fresh again.
	const settings = host.settings();
	// 7. Warm, under the credential that made the capture only.
	if (warmable(state, entry, engine, settings.cacheWarming, now)) {
		if (credential === undefined || credential !== entry.credential) {
			console.warn(`[chat ${chatId}] the provider credential changed since the captured request; idle warming stops and the capture is cleared`);
			clearLastRequest(chatId, entry.generation);
			return stop();
		}
		// A turn's input is being admitted: check again later. No await
		// separates this test from sending the refresh.
		if (cacheIdleHeld(chatId)) return retryWhileHeld(chatId, state, entry, now);
		return refresh(chatId, state, entry, engine);
	}
	// 8. Compact once; nothing is scheduled after it. A held chat is checked
	// again later. No await separates the hold test from starting the
	// compaction.
	if (settings.compaction.idleCompaction) {
		if (cacheIdleHeld(chatId)) return retryWhileHeld(chatId, state, entry, now);
		stop();
		compactIdle(chatId, host, settings.compaction.idleThresholdTokens);
		return;
	}
	// 9. Otherwise nothing.
	stop();
}

/** Set the record's timer to check again `HELD_RETRY_MS` from now when the
 *  capture is still alive at that time; otherwise forget the record. */
function retryWhileHeld(chatId: string, state: IdleState, entry: LastRequest, now: number): void {
	if (entry.expiresAt <= now + HELD_RETRY_MS) return void release(chatId, state);
	state.timer = state.clock.setTimer(() => check(chatId, state), HELD_RETRY_MS);
}

/** Does every warming precondition hold? The window runs from the last real
 *  conversation request, never from a refresh. */
function warmable(state: IdleState, entry: LastRequest, engine: PiEngine, warming: Required<CacheWarmingSettings>, now: number): boolean {
	if (!warming.enabled) return false;
	if (now - entry.requestSentAt >= warming.windowMinutes * 60_000) return false;
	// An unset setting resolves as Pi resolves it.
	if (resolveRetention(state.host.cacheRetention()) !== entry.retention) return false;
	if (engine.level !== entry.level) return false;
	// The engine sends no reasoning when the level is off.
	const reasoning = engine.level === "off" ? undefined : engine.level;
	if (!isCacheWarmingReplayable(entry.model, { ...entry.options, reasoning })) return false;
	return evaluateCacheWarming(entry.model, promptTokensOf(entry.reply.usage), "idle").economicsAvailable;
}

/** The id of the saved record's last assistant message. */
function lastAssistantId(chatStore: ChatStore, chatId: string): string | undefined {
	return chatStore.getChat(chatId)?.messages.findLast((message) => (message as { role?: string }).role === "assistant")?.id;
}

/** Send one refresh and act on its reply. */
async function refresh(chatId: string, state: IdleState, entry: LastRequest, engine: PiEngine): Promise<void> {
	const { clock } = state;
	const controller = new AbortController();
	const deadline = new AbortController();
	// A cancel or the deadline aborts the request.
	const signal = AbortSignal.any([controller.signal, deadline.signal]);
	let settle: () => void = () => {};
	let abandon: () => void = () => {};
	const handle: Refresh = {
		controller,
		settled: new Promise<void>((resolve) => { settle = resolve; }),
		abandoned: new Promise<void>((resolve) => { abandon = resolve; }),
	};
	state.refresh = handle;
	let abortTimer: unknown;
	signal.addEventListener("abort", () => { abortTimer = clock.setTimer(async () => abandon(), ABORTED_REFRESH_WAIT_MS); }, { once: true });
	// At the deadline the request is aborted and the refresh is a miss: it
	// warns, clears the capture and forgets the record. Usage the request
	// reports afterwards is still recorded.
	const deadlineTimer = clock.setTimer(async () => {
		deadline.abort();
		if (state.refresh !== handle || chats().get(chatId) !== state) return;
		console.warn(`[chat ${chatId}] prompt cache refresh did not finish within ${REFRESH_DEADLINE_MS / 1000} seconds; idle warming stops until the next turn`);
		clearLastRequest(chatId, entry.generation);
		release(chatId, state);
	}, REFRESH_DEADLINE_MS);
	// The usage entry keys to the last assistant message before the refresh
	// is sent, so a turn that starts meanwhile cannot take it.
	const messageId = lastAssistantId(state.host.chatStore, chatId);
	const sentAt = state.clock.now();
	const dispatchedAt = Date.now();
	// The capture outlives its old expiry until this refresh settles: a hit
	// that returns after that moment still extends it.
	const releaseCapture = holdLastRequest(chatId, entry.generation);
	try {
		let reply: AssistantMessage | undefined;
		let failure: unknown;
		try {
			reply = await engine.streamFn(entry.model, entry.context, getCacheWarmingRequestOptions(entry.options ?? {}, signal)).result();
		} catch (err) {
			failure = err;
		}
		if (state.refresh === handle) state.refresh = undefined;
		// Another model served the refresh: its usage is that model's.
		const served = reply?.responseModel;
		const otherModel = served !== undefined && served !== entry.model.id ? served : undefined;
		if (reply && reportsTokens(reply.usage)) recordRefresh(state, chatId, messageId, otherModel === undefined ? entry.modelId : `${entry.model.provider}:${otherModel}`, reply.usage);
		// A new turn, a deletion, shutdown or the deadline aborted the refresh
		// and forgot the record: stop quietly.
		if (controller.signal.aborted || chats().get(chatId) !== state) return;
		if (otherModel !== undefined) {
			console.warn(`[chat ${chatId}] prompt cache refresh was served by ${otherModel} instead of ${entry.model.id}; idle warming stops until the next turn`);
			clearLastRequest(chatId, entry.generation);
			release(chatId, state);
			return;
		}
		const finished = reply && reply.stopReason !== "error" && reply.stopReason !== "aborted";
		// Positive cache reads do not prove a full hit: the refresh must read
		// most of the captured prompt.
		const cacheRead = reply?.usage?.cacheRead ?? 0;
		const promptTokens = promptTokensOf(entry.reply.usage);
		if (finished && cacheRead > 0 && cacheRead >= CACHE_READ_MIN_SHARE * promptTokens) {
			// A newer capture replaced the replayed one: leave it alone.
			const refreshed = refreshLastRequest(chatId, entry.generation, sentAt, dispatchedAt) ? lastRequestOf(chatId, state.clock.now()) : undefined;
			if (refreshed) arm(chatId, state, refreshed);
			else release(chatId, state);
			return;
		}
		// A miss wrote the context to the cache again at full price, or the
		// request failed: the entry can no longer be shown to be there.
		if (finished) console.warn(`[chat ${chatId}] prompt cache refresh read ${cacheRead} cached tokens of the ${promptTokens}-token captured prompt; idle warming stops until the next turn`);
		else console.warn(`[chat ${chatId}] prompt cache refresh failed; idle warming stops until the next turn`, ...(failure === undefined ? [] : [failure]));
		clearLastRequest(chatId, entry.generation);
		release(chatId, state);
	} finally {
		releaseCapture?.();
		clock.clearTimer(deadlineTimer);
		if (abortTimer !== undefined) clock.clearTimer(abortTimer);
		settle();
	}
}

/** Record a refresh call's usage as a cache-refresh entry keyed to
 *  `messageId` under `model`. */
function recordRefresh(state: IdleState, chatId: string, messageId: string | undefined, model: string, usage: Usage): void {
	if (!messageId) return;
	state.host.chatStore.appendTurnUsage(chatId, {
		id: crypto.randomUUID(),
		kind: "cache-refresh",
		messageId,
		at: new Date().toISOString(),
		model,
		steps: [callUsage(usage)],
	});
	emit("record-changed", { chatId });
}

/** Start one compaction through the settle kick's machinery when the
 *  projected context is above the smaller of the idle threshold and the
 *  effective size threshold. It summarises only on the cached prefix
 *  (requirePrefix), and it joins the same in-flight registry, so the next
 *  turn-start gate awaits it. */
function compactIdle(chatId: string, host: CacheIdleHost, idleThresholdTokens: number): void {
	const deps = host.compactionDeps(chatId);
	const record = deps?.chatStore.getChat(chatId);
	if (!deps || !record) return;
	const thresholdTokens = Math.min(idleThresholdTokens, deps.thresholdTokens);
	const model = deps.includeReasoning ? deps.engine.model : undefined;
	if (projectedContextTokens(record.messages, deps.systemPromptTokens, model) <= thresholdTokens) return;
	const idleDeps: CompactionDeps = { ...deps, thresholdTokens, requirePrefix: true };
	kickCompaction(() => idleDeps, chatId);
}

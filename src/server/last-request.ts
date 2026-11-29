/**
 * The last conversation request per chat that the provider confirmed cached.
 * Compaction reads it to send its summary request on the same cached prefix
 * while that cache entry is still alive, and idle warming replays it.
 *
 * An entry goes through two states. At dispatch it is pending and nobody can
 * read it. When the reply arrives, the entry is published only if the reply
 * shows the message breakpoint was cached (`cacheEvidence`); otherwise it is
 * deleted. Each dispatch deletes the chat's previous entry before it calls
 * the stream function, so an older entry is never readable while a newer
 * request is in flight, a dispatch that throws leaves nothing, and an older
 * reply cannot publish over a newer request.
 *
 * Only requests on a route in `cacheReplayRoute` are kept, and only when
 * their options can be replayed (`replayOptions`). Any other request deletes
 * the chat's entry.
 *
 * The cache lifetime is measured on a monotonic clock (`performance.now()`),
 * so a wall clock change cannot extend it. `dispatchedAt` keeps the wall
 * clock time for records.
 *
 * Each entry has a timer that removes it from the map when its cache
 * expires, pending or published, so an expired conversation is not kept in
 * memory until the next request. The timer is unref'd, moves with a refresh,
 * is cleared when the entry is replaced or removed, and is cleared at server
 * shutdown.
 *
 * Each entry carries a generation number, so a reader that acted on one
 * capture can tell whether the chat's current capture is still the same one.
 * It also carries a SHA-256 fingerprint of the credential Pi resolved for the
 * provider at dispatch (`credentialFingerprint`). An entry whose fingerprint
 * cannot be computed is never published.
 *
 * The entry holds references to the context and the reply, not copies. The
 * agent loop builds a new context object for every request, and the agent's
 * `convertToLlm` (`toLlmMessages`) returns a new message array each time.
 * The loop never changes them after dispatch. The replay options are stored
 * as structured clones.
 */

import { createHash } from "node:crypto";
import {
	getPromptCacheTtlMs,
	type Api,
	type AssistantMessage,
	type CacheRetention,
	type Model,
	type SimpleStreamOptions,
	type StreamFunction,
} from "@earendil-works/pi-ai";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { piModels } from "../agent/models.ts";
import { onServerShutdown, serverIsShuttingDown } from "./shutdown.ts";

/** What the conversation engine applies to the request being dispatched.
 * The capture sits outside the engine, so it reads these separately. */
export interface EngineRequestState {
	/** The retention setting the engine passes; undefined when unset. */
	retention: CacheRetention | undefined;
	level: ThinkingLevel | undefined;
}

export interface LastRequest {
	model: Model<Api>;
	context: Parameters<StreamFunction>[1];
	/** The replayable options (REPLAY_OPTION_KEYS); undefined when the
	 *  request carried none of them. */
	options: SimpleStreamOptions | undefined;
	/** Identifies the capture. Each dispatch takes a higher number, and a
	 *  refresh keeps it. */
	generation: number;
	/** Date.now() when the request or the last successful refresh was handed
	 *  to the provider stream. For records only; expiry never reads it. */
	dispatchedAt: number;
	/** The monotonic clock (performance.now() in production) when the
	 *  conversation request was handed to the provider stream. A refresh
	 *  never changes it. The warm window runs from it. */
	requestSentAt: number;
	/** The monotonic clock when the conversation request or the last
	 *  successful refresh was handed to the provider stream. The expiry runs
	 *  from it. */
	sentAt: number;
	/** SHA-256 of the credential Pi resolved for the provider when the
	 *  request was dispatched (`credentialFingerprint`). */
	credential: string;
	/** The cache lifetime of the request's retention in milliseconds. */
	lifetimeMs: number;
	/** sentAt plus lifetimeMs, on the same monotonic clock. */
	expiresAt: number;
	/** "provider:id" of model. */
	modelId: string;
	/** The cache retention the request used, resolved as Pi resolves an
	 *  unset setting (`resolveRetention`). */
	retention: CacheRetention;
	/** The thinking level the engine applied. */
	level: ThinkingLevel | undefined;
	/** The final assistant message of the request. */
	reply: AssistantMessage;
}

/** The retention a request uses. An unset setting resolves as Pi resolves
 * it: "long" when PI_CACHE_RETENTION is "long", otherwise "short". */
export function resolveRetention(retention: CacheRetention | undefined): CacheRetention {
	return retention ?? (process.env.PI_CACHE_RETENTION === "long" ? "long" : "short");
}

/** Option keys a replay sends again. Each is plain data that changes the
 * provider request, and the engine does not supply it itself. The engine
 * supplies auth, cache retention and reasoning; the agent loop's hooks,
 * callbacks, abort signal and API key belong to the finished turn. */
const REPLAY_OPTION_KEYS = [
	"sessionId",
	"transport",
	"identity",
	"maxTokens",
	"temperature",
] as const satisfies readonly (keyof SimpleStreamOptions)[];

/** Option keys that change the provider request in ways a replay is not
 * shown to keep cached. A request that carries any of them is not stored. */
const INELIGIBLE_OPTION_KEYS = [
	"headers",
	"metadata",
	"toolChoice",
	"samplingParams",
	"thinkingBudgets",
	"disableContinuation",
] as const satisfies readonly (keyof SimpleStreamOptions)[];

/** The replayable options of a request, each a structured clone. `options`
 * is undefined when the request carried none of them. Null when the request
 * carried an ineligible option or a kept value that cannot be cloned (a
 * function, for example): such a request is not stored. */
export function replayOptions(options: SimpleStreamOptions | undefined): { options: SimpleStreamOptions | undefined } | null {
	if (!options) return { options: undefined };
	if (INELIGIBLE_OPTION_KEYS.some((key) => options[key] !== undefined)) return null;
	const kept: Record<string, unknown> = {};
	for (const key of REPLAY_OPTION_KEYS) {
		const value = options[key];
		if (value === undefined) continue;
		try {
			kept[key] = structuredClone(value);
		} catch {
			return null;
		}
	}
	return { options: Object.keys(kept).length ? (kept as SimpleStreamOptions) : undefined };
}

/** Routes whose prompt cache this app replays against: the direct Anthropic
 *  provider on the Anthropic Messages API. */
export function cacheReplayRoute(model: Model<Api>): boolean {
	return model.provider === "anthropic" && model.api === "anthropic-messages";
}

/** The timers that remove an entry when its cache expires. Tests inject
 *  their own. */
export interface ExpiryTimers {
	setTimer(run: () => void, delayMs: number): unknown;
	clearTimer(timer: unknown): void;
}

/** Real timers, unref'd so a pending removal never keeps the process
 *  alive. */
const systemTimers: ExpiryTimers = {
	setTimer: (run, delayMs) => {
		const timer = setTimeout(run, delayMs);
		timer.unref?.();
		return timer;
	},
	clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

interface Entry {
	request: Omit<LastRequest, "reply" | "credential">;
	/** Set when the reply published the entry. */
	reply?: AssistantMessage;
	/** Set with `reply`. */
	credential?: string;
	/** The capture's monotonic clock. */
	now: () => number;
	timers: ExpiryTimers;
	/** The timer that removes the entry at its expiry. */
	expiry?: unknown;
	/** The number of holds an in-flight cache refresh has on the entry.
	 *  While held, an expired entry is not removed. */
	held?: number;
}

// Next route handlers can load separate module instances, so the map and the
// generation counter live on globalThis (the same registry pattern as
// compaction.ts).
const g = globalThis as typeof globalThis & { __lhLastRequest?: Map<string, Entry>; __lhLastRequestGeneration?: number };
function entries(): Map<string, Entry> {
	if (!g.__lhLastRequest) {
		g.__lhLastRequest = new Map();
		onServerShutdown(clearExpiryTimers);
	}
	return g.__lhLastRequest;
}

/** Remove the chat's entry and clear its expiry timer. Creates no map when
 *  none exists. */
function remove(chatId: string): void {
	const entry = g.__lhLastRequest?.get(chatId);
	if (!entry) return;
	if (entry.expiry !== undefined) entry.timers.clearTimer(entry.expiry);
	entry.expiry = undefined;
	g.__lhLastRequest!.delete(chatId);
}

/** Set the entry's timer for its expiry, replacing an earlier one. A timer
 *  that fires before the expiry on the capture's clock is set again for the
 *  rest. */
function armExpiry(chatId: string, entry: Entry): void {
	if (entry.expiry !== undefined) entry.timers.clearTimer(entry.expiry);
	entry.expiry = undefined;
	// A draining server sets no new timer; its entries go with the process.
	if (serverIsShuttingDown()) return;
	entry.expiry = entry.timers.setTimer(() => {
		entry.expiry = undefined;
		if (entries().get(chatId) !== entry) return;
		// A held entry waits for its refresh, which extends or removes it.
		if (entry.held) return;
		if (entry.now() >= entry.request.expiresAt) remove(chatId);
		else armExpiry(chatId, entry);
	}, Math.max(0, entry.request.expiresAt - entry.now()));
}

/** Hold the chat's published entry of that generation while a cache refresh
 * of it is in flight. The refresh was sent before the expiry, so a hit that
 * returns after the old expiry still extends the entry. While held, the
 * expiry timer, a sweep and a read leave an expired entry in place, and a
 * read does not return it. Returns the release, which removes the entry when
 * it is still expired and otherwise sets its timer again; a second call does
 * nothing. Undefined when the chat has no published entry of that
 * generation. */
export function holdLastRequest(chatId: string, generation: number): (() => void) | undefined {
	const entry = g.__lhLastRequest?.get(chatId);
	if (!entry?.reply || entry.request.generation !== generation) return undefined;
	entry.held = (entry.held ?? 0) + 1;
	let released = false;
	return () => {
		if (released) return;
		released = true;
		entry.held = (entry.held ?? 1) - 1;
		if (entry.held > 0 || g.__lhLastRequest?.get(chatId) !== entry) return;
		if (entry.now() >= entry.request.expiresAt) remove(chatId);
		else if (entry.expiry === undefined) armExpiry(chatId, entry);
	};
}

/** Clear every entry's expiry timer (server shutdown). The entries stay. */
function clearExpiryTimers(): void {
	for (const entry of entries().values()) {
		if (entry.expiry !== undefined) entry.timers.clearTimer(entry.expiry);
		entry.expiry = undefined;
	}
}
function nextGeneration(): number {
	g.__lhLastRequestGeneration = (g.__lhLastRequestGeneration ?? 0) + 1;
	return g.__lhLastRequestGeneration;
}

/** A SHA-256 hex digest of the credential Pi resolves for the provider: the
 * auth values (API key, headers and base URL) and the provider configuration
 * values that `Models.getAuth` returns. For Anthropic that is a stored
 * credential when one exists, otherwise ANTHROPIC_AUTH_TOKEN, then
 * ANTHROPIC_OAUTH_TOKEN, then ANTHROPIC_API_KEY, then the workload identity
 * federation settings. Undefined when Pi resolves no credential or the
 * resolution fails. The secret itself is never kept. The key order of the
 * headers and the configuration values does not change the digest. */
export async function credentialFingerprint(provider: string): Promise<string | undefined> {
	try {
		const resolved = await piModels().getAuth(provider);
		if (!resolved) return undefined;
		const { apiKey, headers, baseUrl } = resolved.auth;
		// The fields go in a fixed order; the headers and configuration values
		// go as [key, value] pairs sorted by key.
		const value = JSON.stringify({ apiKey: apiKey ?? null, headers: sortedEntries(headers), baseUrl: baseUrl ?? null, env: sortedEntries(resolved.env) });
		return createHash("sha256").update(value).digest("hex");
	} catch {
		return undefined;
	}
}

/** The record's [key, value] pairs sorted by key; null without a record. */
function sortedEntries(record: Readonly<Record<string, unknown>> | undefined): [string, unknown][] | null {
	return record ? Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)) : null;
}

/** The monotonic clock the capture and its readers use by default. */
export function monotonicNow(): number {
	return performance.now();
}

/** Delete every entry whose cache lifetime has ended, except one a refresh
 *  holds. */
function sweepExpired(now: number): void {
	for (const [chatId, entry] of [...entries()]) {
		if (now >= entry.request.expiresAt && !entry.held) remove(chatId);
	}
}

/** Does this reply show that the provider cached the request up to its
 * message breakpoint? It finished (stop reason neither `error` nor
 * `aborted`), it reports cache read or cache write tokens, its fresh input is
 * at most 10% of the prompt, and no other model served it. */
function cacheEvidence(reply: AssistantMessage, model: Model<Api>): boolean {
	if (reply.stopReason === "error" || reply.stopReason === "aborted") return false;
	if (reply.responseModel !== undefined && reply.responseModel !== model.id) return false;
	const input = reply.usage?.input ?? 0;
	const cached = (reply.usage?.cacheRead ?? 0) + (reply.usage?.cacheWrite ?? 0);
	return cached > 0 && input <= 0.1 * (input + cached);
}

/** Wrap a stream function so each call records its request as the chat's
 * latest, then calls through unchanged. `engineState` returns the cache
 * retention and thinking level the engine applies to that request. `now` is
 * the monotonic clock, and `timers` remove the entry at its expiry (tests
 * inject both). The agent receives the stream as returned. The capture waits
 * on its final result and on the credential fingerprint, which it starts
 * computing at dispatch. */
export function captureRequests(
	chatId: string,
	streamFn: StreamFunction,
	engineState: () => EngineRequestState,
	now: () => number = monotonicNow,
	timers: ExpiryTimers = systemTimers,
): StreamFunction {
	return (model, context, options) => {
		const sentAt = now();
		const dispatchedAt = Date.now();
		sweepExpired(sentAt);
		// Nothing older stays readable, even when the dispatch below throws.
		remove(chatId);
		const state = engineState();
		const retention = resolveRetention(state.retention);
		const lifetime = getPromptCacheTtlMs(model, { cacheRetention: retention });
		const replay = replayOptions(options as SimpleStreamOptions | undefined);
		const stream = streamFn(model, context, options);
		// No cache entry the replay could read: unknown lifetime, retention
		// "none", a route outside the allowlist, or options a replay cannot
		// send again.
		if (lifetime === undefined || !cacheReplayRoute(model) || !replay) return stream;
		const credential = credentialFingerprint(model.provider);
		const entry: Entry = {
			request: {
				model,
				context,
				options: replay.options,
				generation: nextGeneration(),
				dispatchedAt,
				requestSentAt: sentAt,
				sentAt,
				lifetimeMs: lifetime,
				expiresAt: sentAt + lifetime,
				modelId: `${model.provider}:${model.id}`,
				retention,
				level: state.level,
			},
			now,
			timers,
		};
		entries().set(chatId, entry);
		armExpiry(chatId, entry);
		const settle = (reply: AssistantMessage | undefined, fingerprint: string | undefined) => {
			// A newer dispatch, a clear, a sweep or the expiry timer has removed
			// this entry.
			if (entries().get(chatId) !== entry) return;
			if (reply && fingerprint !== undefined && cacheEvidence(reply, model)) {
				entry.reply = reply;
				entry.credential = fingerprint;
			} else remove(chatId);
		};
		Promise.resolve()
			.then(() => stream.result())
			.then(async (reply) => settle(reply, await credential), () => settle(undefined, undefined));
		return stream;
	};
}

/** The chat's latest published request while its cache lifetime lasts. An
 * expired entry is deleted on read, unless a refresh holds it. `now` is the monotonic clock. */
export function lastRequestOf(chatId: string, now = monotonicNow()): LastRequest | undefined {
	const entry = entries().get(chatId);
	if (!entry) return undefined;
	if (now >= entry.request.expiresAt) {
		if (!entry.held) remove(chatId);
		return undefined;
	}
	return entry.reply && entry.credential !== undefined ? { ...entry.request, reply: entry.reply, credential: entry.credential } : undefined;
}

/** After a refresh of the chat's cache entry succeeded, move the published
 * entry's last send times to the refresh's, and its expiry and the timer
 * that removes it to the new send time plus the entry's lifetime.
 * `requestSentAt` stays. `sentAt` is on the monotonic clock and
 * `dispatchedAt` on the wall clock. Returns false and changes nothing when
 * the chat has no published entry of that generation. */
export function refreshLastRequest(chatId: string, generation: number, sentAt: number, dispatchedAt = Date.now()): boolean {
	const entry = entries().get(chatId);
	if (!entry?.reply || entry.request.generation !== generation) return false;
	entry.request = { ...entry.request, dispatchedAt, sentAt, expiresAt: sentAt + entry.request.lifetimeMs };
	armExpiry(chatId, entry);
	return true;
}

/** Forget the chat's captured request. With a generation, forget it only
 * when the current entry has that generation. */
export function clearLastRequest(chatId: string, generation?: number): void {
	if (generation !== undefined && g.__lhLastRequest?.get(chatId)?.request.generation !== generation) return;
	remove(chatId);
}

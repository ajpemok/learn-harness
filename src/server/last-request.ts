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
 * The entry holds references to the context and the reply, not copies. The
 * agent loop builds a new context object for every request, and the agent's
 * `convertToLlm` (`toLlmMessages`) returns a new message array each time.
 * The loop never changes them after dispatch. The replay options are stored
 * as structured clones.
 */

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
	/** Date.now() when the request was handed to the provider stream. For
	 *  records only; expiry never reads it. */
	dispatchedAt: number;
	/** The monotonic clock (performance.now() in production) when the
	 *  request was handed to the provider stream. */
	sentAt: number;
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

interface Entry {
	request: Omit<LastRequest, "reply">;
	/** Set when the reply published the entry. */
	reply?: AssistantMessage;
}

// Next route handlers can load separate module instances, so the map lives on
// globalThis (the same registry pattern as compaction.ts).
const g = globalThis as typeof globalThis & { __lhLastRequest?: Map<string, Entry> };
function entries(): Map<string, Entry> {
	return (g.__lhLastRequest ??= new Map());
}

/** The monotonic clock the capture and its readers use by default. */
export function monotonicNow(): number {
	return performance.now();
}

/** Delete every entry whose cache lifetime has ended. */
function sweepExpired(now: number): void {
	for (const [chatId, entry] of entries()) {
		if (now >= entry.request.expiresAt) entries().delete(chatId);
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
 * the monotonic clock (tests inject one). The agent receives the stream as
 * returned; the capture only waits on its final result. */
export function captureRequests(
	chatId: string,
	streamFn: StreamFunction,
	engineState: () => EngineRequestState,
	now: () => number = monotonicNow,
): StreamFunction {
	return (model, context, options) => {
		const sentAt = now();
		const dispatchedAt = Date.now();
		sweepExpired(sentAt);
		// Nothing older stays readable, even when the dispatch below throws.
		entries().delete(chatId);
		const state = engineState();
		const retention = resolveRetention(state.retention);
		const lifetime = getPromptCacheTtlMs(model, { cacheRetention: retention });
		const replay = replayOptions(options as SimpleStreamOptions | undefined);
		const stream = streamFn(model, context, options);
		// No cache entry the replay could read: unknown lifetime, retention
		// "none", a route outside the allowlist, or options a replay cannot
		// send again.
		if (lifetime === undefined || !cacheReplayRoute(model) || !replay) return stream;
		const entry: Entry = {
			request: {
				model,
				context,
				options: replay.options,
				dispatchedAt,
				sentAt,
				lifetimeMs: lifetime,
				expiresAt: sentAt + lifetime,
				modelId: `${model.provider}:${model.id}`,
				retention,
				level: state.level,
			},
		};
		entries().set(chatId, entry);
		const settle = (reply: AssistantMessage | undefined) => {
			// A newer dispatch, a clear or a sweep has replaced this entry.
			if (entries().get(chatId) !== entry) return;
			if (reply && cacheEvidence(reply, model)) entry.reply = reply;
			else entries().delete(chatId);
		};
		Promise.resolve()
			.then(() => stream.result())
			.then(settle, () => settle(undefined));
		return stream;
	};
}

/** The chat's latest published request while its cache lifetime lasts. An
 * expired entry is deleted on read. `now` is the monotonic clock. */
export function lastRequestOf(chatId: string, now = monotonicNow()): LastRequest | undefined {
	const entry = entries().get(chatId);
	if (!entry) return undefined;
	if (now >= entry.request.expiresAt) {
		entries().delete(chatId);
		return undefined;
	}
	return entry.reply ? { ...entry.request, reply: entry.reply } : undefined;
}

/** After a refresh of the chat's cache entry succeeded, move the published
 * entry's send times to the refresh's and its expiry to the new send time
 * plus the entry's lifetime. `sentAt` is on the monotonic clock and `dispatchedAt` on the
 * wall clock. Does nothing when the chat has no published entry. */
export function refreshLastRequest(chatId: string, sentAt: number, dispatchedAt = Date.now()): void {
	const entry = entries().get(chatId);
	if (!entry?.reply) return;
	entry.request = { ...entry.request, dispatchedAt, sentAt, expiresAt: sentAt + entry.request.lifetimeMs };
}

/** Forget the chat's captured request. */
export function clearLastRequest(chatId: string): void {
	entries().delete(chatId);
}

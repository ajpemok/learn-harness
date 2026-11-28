/**
 * The last conversation request per chat that the provider confirmed wrote
 * or read its prompt cache. Compaction reads it to send its summary request
 * on the same cached prefix while that cache entry is still alive.
 *
 * An entry goes through two states. At dispatch it is pending and nobody can
 * read it. When the reply arrives, the entry is published only if the reply
 * finished (stop reason neither `error` nor `aborted`) and its usage reports
 * cache read or cache write tokens; otherwise it is deleted. Each dispatch
 * replaces the chat's previous entry at once, so an older entry is never
 * readable while a newer request is in flight, and an older reply cannot
 * publish over a newer request.
 *
 * Only requests on a route in `cacheReplayRoute` are kept. Any other request
 * deletes the chat's entry.
 *
 * The entry holds references to the context and the reply, not copies. The
 * agent loop builds a new context object for every request, and the agent's
 * `convertToLlm` (`toLlmMessages`) returns a new message array each time.
 * The loop never changes them after dispatch.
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
	retention: CacheRetention | undefined;
	level: ThinkingLevel | undefined;
}

export interface LastRequest {
	model: Model<Api>;
	context: Parameters<StreamFunction>[1];
	/** The replayable options (REPLAY_OPTION_KEYS); undefined when the
	 *  request carried none of them. */
	options: SimpleStreamOptions | undefined;
	/** Date.now() when the request was handed to the provider stream. */
	dispatchedAt: number;
	/** dispatchedAt plus the cache lifetime of the request's retention. */
	expiresAt: number;
	/** "provider:id" of model. */
	modelId: string;
	/** The cache retention the engine applied. */
	retention: CacheRetention | undefined;
	/** The thinking level the engine applied. */
	level: ThinkingLevel | undefined;
	/** The final assistant message of the request. */
	reply: AssistantMessage;
}

/** Option keys a replay sends again. Each is plain data that changes the
 * provider request, and the engine does not supply it itself. The engine
 * supplies auth, cache retention and reasoning; the agent loop's hooks,
 * callbacks, abort signal and API key belong to the finished turn. */
const REPLAY_OPTION_KEYS = [
	"sessionId",
	"transport",
	"thinkingBudgets",
	"identity",
	"headers",
	"metadata",
	"maxTokens",
	"temperature",
	"samplingParams",
	"toolChoice",
	"disableContinuation",
] as const satisfies readonly (keyof SimpleStreamOptions)[];

/** The allowlisted options of a request, or undefined when none is set.
 * A function value is never kept, whatever its key. */
export function replayOptions(options: SimpleStreamOptions | undefined): SimpleStreamOptions | undefined {
	if (!options) return undefined;
	const kept: Record<string, unknown> = {};
	for (const key of REPLAY_OPTION_KEYS) {
		const value = options[key];
		if (value !== undefined && typeof value !== "function") kept[key] = value;
	}
	return Object.keys(kept).length ? (kept as SimpleStreamOptions) : undefined;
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

/** Delete every entry whose cache lifetime has ended. */
function sweepExpired(now: number): void {
	for (const [chatId, entry] of entries()) {
		if (now >= entry.request.expiresAt) entries().delete(chatId);
	}
}

/** Does this reply show that the provider wrote or read a cache entry? */
function cacheEvidence(reply: AssistantMessage): boolean {
	if (reply.stopReason === "error" || reply.stopReason === "aborted") return false;
	return (reply.usage?.cacheRead ?? 0) + (reply.usage?.cacheWrite ?? 0) > 0;
}

/** Wrap a stream function so each call records its request as the chat's
 * latest, then calls through unchanged. `engineState` returns the cache
 * retention and thinking level the engine applies to that request. The
 * agent receives the stream as returned; the capture only waits on its
 * final result. */
export function captureRequests(chatId: string, streamFn: StreamFunction, engineState: () => EngineRequestState): StreamFunction {
	return (model, context, options) => {
		const dispatchedAt = Date.now();
		sweepExpired(dispatchedAt);
		const { retention, level } = engineState();
		const lifetime = getPromptCacheTtlMs(model, { cacheRetention: retention });
		const stream = streamFn(model, context, options);
		if (lifetime === undefined || !cacheReplayRoute(model)) {
			// No cache entry the replay could read: unknown lifetime,
			// retention "none", or a route outside the allowlist.
			entries().delete(chatId);
			return stream;
		}
		const entry: Entry = {
			request: {
				model,
				context,
				options: replayOptions(options as SimpleStreamOptions | undefined),
				dispatchedAt,
				expiresAt: dispatchedAt + lifetime,
				modelId: `${model.provider}:${model.id}`,
				retention,
				level,
			},
		};
		entries().set(chatId, entry);
		const settle = (reply: AssistantMessage | undefined) => {
			// A newer dispatch, a clear or a sweep has replaced this entry.
			if (entries().get(chatId) !== entry) return;
			if (reply && cacheEvidence(reply)) entry.reply = reply;
			else entries().delete(chatId);
		};
		Promise.resolve()
			.then(() => stream.result())
			.then(settle, () => settle(undefined));
		return stream;
	};
}

/** The chat's latest published request while its cache lifetime lasts. An
 * expired entry is deleted on read. */
export function lastRequestOf(chatId: string, now = Date.now()): LastRequest | undefined {
	const entry = entries().get(chatId);
	if (!entry) return undefined;
	if (now >= entry.request.expiresAt) {
		entries().delete(chatId);
		return undefined;
	}
	return entry.reply ? { ...entry.request, reply: entry.reply } : undefined;
}

/** After a refresh of the chat's cache entry succeeded, move the published
 * entry's send time to the refresh's and its expiry forward by the same
 * lifetime. Does nothing when the chat has no published entry. */
export function refreshLastRequest(chatId: string, dispatchedAt: number): void {
	const entry = entries().get(chatId);
	if (!entry?.reply) return;
	const lifetime = entry.request.expiresAt - entry.request.dispatchedAt;
	entry.request = { ...entry.request, dispatchedAt, expiresAt: dispatchedAt + lifetime };
}

/** Forget the chat's captured request. */
export function clearLastRequest(chatId: string): void {
	entries().delete(chatId);
}

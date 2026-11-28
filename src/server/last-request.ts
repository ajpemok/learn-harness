/**
 * The last conversation request per chat: the model, context and options the
 * teaching agent handed to its stream function, and when. Compaction reads it
 * to decide whether the provider's prompt cache for that request is still warm
 * and, if so, to send its summary request on the same cached prefix.
 *
 * The capture holds references, not copies. The agent loop builds a new
 * context object and a new options object for every request, and the agent's
 * `convertToLlm` (`toLlmMessages`) returns a new message array each time. The
 * loop never changes them after dispatch: it writes streamed messages into its
 * own transcript array, not into the request context.
 */

import type { Api, Model, StreamFunction } from "@earendil-works/pi-ai";

export interface LastRequest {
	model: Model<Api>;
	context: Parameters<StreamFunction>[1];
	options: NonNullable<Parameters<StreamFunction>[2]> | undefined;
	/** Date.now() when the request was handed to the provider stream. */
	dispatchedAt: number;
	/** "provider:id" of model. */
	modelId: string;
}

// Next route handlers can load separate module instances, so the map lives on
// globalThis (the same registry pattern as compaction.ts).
const g = globalThis as typeof globalThis & { __lhLastRequest?: Map<string, LastRequest> };
function requests(): Map<string, LastRequest> {
	return (g.__lhLastRequest ??= new Map());
}

/** Wrap a stream function so each call records its arguments as the chat's
 * latest request, then calls through unchanged. */
export function captureRequests(chatId: string, streamFn: StreamFunction): StreamFunction {
	return (model, context, options) => {
		requests().set(chatId, {
			model,
			context,
			options,
			dispatchedAt: Date.now(),
			modelId: `${model.provider}:${model.id}`,
		});
		return streamFn(model, context, options);
	};
}

/** The chat's latest captured request, if any. */
export function lastRequestOf(chatId: string): LastRequest | undefined {
	return requests().get(chatId);
}

/** Forget the chat's captured request. */
export function clearLastRequest(chatId: string): void {
	requests().delete(chatId);
}

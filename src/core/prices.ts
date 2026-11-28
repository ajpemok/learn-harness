/** Client-safe accounting folds. Rates and calculation live on the server,
 * using Pi's catalog and calculateCost; no copied pricing table lives here. */
import type { CallUsage, ChatRecord, JobRecord, TurnUsage } from "./contracts.ts";
import { NATIVE_SUBSCRIPTIONS } from "./contracts/subscriptions.ts";

export type CallPricer = (usage: Partial<CallUsage>, model: string) => number | null;
export interface SessionPricing {
	cost: number;
	unpriced: number;
	subscription?: number;
	subscriptionProviders?: string[];
	/** Derived at read time, keyed by the persisted turn's id. Never stored. */
	turnCosts: Record<string, number | null>;
	/** Cold cache turns and cache refresh calls; see sessionCacheStats. */
	cache: {
		coldTurns: number;
		eligibleTurns: number;
		extraCost: number | null;
		apiRateEstimate: boolean;
		refreshes: number;
		refreshCost: number | null;
	};
}

/** A cache refresh call counts toward money totals only. It is not a
 * conversation turn. */
export function isCacheRefresh(turn: Pick<TurnUsage, "kind">): boolean {
	return turn.kind === "cache-refresh";
}

/** Cache refresh and compaction attempt entries count toward money totals
 * only. Neither is a conversation turn. */
export function isMoneyOnlyEntry(turn: Pick<TurnUsage, "kind">): boolean {
	return turn.kind === "cache-refresh" || turn.kind === "compaction-attempt";
}

export function isChatGPTPlan(model: string | undefined): boolean {
	return model?.startsWith("chatgpt:") === true;
}
export function subscriptionLabel(model: string | undefined): string | undefined {
	if (isChatGPTPlan(model)) return "ChatGPT";
	return NATIVE_SUBSCRIPTIONS.find((p) => model?.startsWith(`${p.logicalId}:`))?.label;
}
export function isSubscriptionModel(model: string | undefined): boolean { return subscriptionLabel(model) !== undefined; }
export function subscriptionLabels(models: readonly (string | undefined)[]): string[] {
	return [...new Set(models.flatMap((model) => { const label = subscriptionLabel(model); return label ? [label] : []; }))];
}

/** Absent stays absent. Long-cache precision is unknown if any write-bearing
 * step lacks the split; never silently turn that missing detail into zero. */
export function sumSteps(steps: readonly CallUsage[]): CallUsage {
	const sumIfAny = (vals: (number | undefined)[]): number | undefined =>
		vals.every((v) => v === undefined) ? undefined : vals.reduce<number>((a, v) => a + (v ?? 0), 0);
	return {
		inputTokens: sumIfAny(steps.map((s) => s.inputTokens)),
		outputTokens: sumIfAny(steps.map((s) => s.outputTokens)),
		cacheReadTokens: sumIfAny(steps.map((s) => s.cacheReadTokens)),
		cacheWriteTokens: sumIfAny(steps.map((s) => s.cacheWriteTokens)),
		cacheWrite1hTokens: steps.some((s) => (s.cacheWriteTokens ?? 0) > 0 && s.cacheWrite1hTokens === undefined)
			? undefined : sumIfAny(steps.map((s) => s.cacheWrite1hTokens)),
		reasoningTokens: sumIfAny(steps.map((s) => s.reasoningTokens)),
	};
}

/** Observed session-wide token reuse, not a prediction of cache warmth.
 * Pi's fresh input excludes both cache buckets. Weight by prompt tokens,
 * never by call percentages; writes count once (the 1h bucket is a subset).
 * Missing cache counts mean no recorded reuse, not proven cache misses.
 * Hide until positive reads exist; incomplete/invalid input cannot yield a rate.
 */
export function sessionCacheHitRate(record: Pick<ChatRecord, "turns">): number | null {
	let promptTokens = 0;
	let cacheReadTokens = 0;
	for (const turn of record.turns ?? []) {
		if (isMoneyOnlyEntry(turn)) continue;
		for (const step of turn.steps) {
			const input = step.inputTokens;
			const read = step.cacheReadTokens ?? 0;
			const write = step.cacheWriteTokens ?? 0;
			if (input === undefined || [input, read, write].some((v) => !Number.isFinite(v) || v < 0)) return null;
			promptTokens += input + read + write;
			cacheReadTokens += read;
		}
	}
	return cacheReadTokens > 0 && Number.isFinite(promptTokens)
		? cacheReadTokens / promptTokens : null;
}

export function turnCost(turn: Pick<TurnUsage, "model" | "steps">, price: CallPricer): number | null {
	if (isSubscriptionModel(turn.model) || turn.steps.length === 0) return null;
	let total = 0;
	for (const step of turn.steps) {
		const cost = price(step, turn.model);
		if (cost === null) return null;
		total += cost;
	}
	return total;
}

/** Folds the turn log into session totals. `price` is the ordinary pricer.
 * `apiRatePrice` prices subscription and CLI models at their API provider's
 * rates; only the cold-turn extra cost uses it. Refresh and compaction attempt
 * entries add to `cost` when priced and never count as unpriced or
 * subscription turns. Only refresh entries count toward `refreshes` and
 * `refreshCost`. */
export function sessionCost(record: Pick<ChatRecord, "turns" | "messages">, price: CallPricer, apiRatePrice: CallPricer): SessionPricing {
	let cost = 0;
	let unpriced = 0;
	let subscription = 0;
	let refreshes = 0;
	let refreshCost: number | null = 0;
	const realModels: string[] = [];
	const turnCosts: Record<string, number | null> = {};
	for (const turn of record.turns ?? []) {
		const dollars = turnCost(turn, price);
		turnCosts[turn.id] = dollars;
		if (isCacheRefresh(turn)) {
			refreshes++;
			if (dollars === null) refreshCost = null;
			else {
				cost += dollars;
				if (refreshCost !== null) refreshCost += dollars;
			}
			continue;
		}
		if (isMoneyOnlyEntry(turn)) {
			if (dollars !== null) cost += dollars;
			continue;
		}
		realModels.push(turn.model);
		if (isSubscriptionModel(turn.model)) subscription++;
		else if (dollars === null) unpriced++;
		else cost += dollars;
	}
	const cache = { ...sessionCacheStats(record, price, apiRatePrice), refreshes, refreshCost };
	return { cost, unpriced, ...(subscription ? { subscription, subscriptionProviders: subscriptionLabels(realModels) } : {}), turnCosts, cache };
}

const isCount = (value: number | undefined): value is number => value !== undefined && Number.isFinite(value) && value >= 0;
const isPositive = (value: number | undefined): boolean => value !== undefined && Number.isFinite(value) && value > 0;

/** Counts cold cache turns and prices what each cost beyond a warm start.
 * Refresh and compaction attempt entries are skipped. A compaction entry (keyed to a compaction
 * marker) breaks the chain between two real turns. A real turn is eligible
 * when it follows a real turn on the same model with no compaction between,
 * its first step reports fresh input, cache reads and cache writes, and an
 * earlier real turn read or wrote a finite number of cache tokens above zero.
 * It is cold when that first step
 * read nothing from the cache. */
function sessionCacheStats(record: Pick<ChatRecord, "turns" | "messages">, price: CallPricer, apiRatePrice: CallPricer) {
	const markers = new Set(record.messages
		.filter((message) => message.role === "custom" && message.customType === "compaction")
		.map((message) => message.id));
	let coldTurns = 0;
	let eligibleTurns = 0;
	let extraCost: number | null = 0;
	let apiRateEstimate = false;
	let previous: TurnUsage | undefined;
	let compactedSincePrevious = false;
	let cacheUsed = false;
	for (const turn of record.turns ?? []) {
		if (isMoneyOnlyEntry(turn)) continue;
		if (markers.has(turn.messageId)) {
			compactedSincePrevious = true;
			continue;
		}
		const first = turn.steps[0];
		if (previous && previous.model === turn.model && !compactedSincePrevious && cacheUsed && first &&
			isCount(first.inputTokens) && isCount(first.cacheReadTokens) && isCount(first.cacheWriteTokens)) {
			eligibleTurns++;
			if (first.cacheReadTokens === 0) {
				coldTurns++;
				const extra = coldTurnExtraCost(previous.steps.at(-1), first, turn.model, price, apiRatePrice);
				if (extra === null) extraCost = null;
				else {
					if (extraCost !== null) extraCost += extra.cost;
					if (extra.apiRate) apiRateEstimate = true;
				}
			}
		}
		if (turn.steps.some((step) => isPositive(step.cacheReadTokens) || isPositive(step.cacheWriteTokens))) cacheUsed = true;
		previous = turn;
		compactedSincePrevious = false;
	}
	return { coldTurns, eligibleTurns, extraCost, apiRateEstimate };
}

/** The cost of a cold first step minus the cost of the same step had the
 * prompt it shares with the previous request been read from the cache. The
 * shared prompt is the smaller of the two prompt sizes. Those tokens move to
 * cache reads from cache writes first, then from fresh input, and the
 * one-hour write share shrinks in proportion. The ordinary pricer is tried
 * first, then the API-rate pricer. Null when neither prices the step, when
 * the previous turn has no steps, or when any count used is missing, invalid
 * or not a whole number. Whole numbers keep both prompt totals equal, so both
 * prices use the same rate tier. */
function coldTurnExtraCost(previousLast: CallUsage | undefined, first: CallUsage, model: string,
	price: CallPricer, apiRatePrice: CallPricer): { cost: number; apiRate: boolean } | null {
	if (!previousLast) return null;
	const previousParts = [previousLast.inputTokens, previousLast.cacheReadTokens, previousLast.cacheWriteTokens];
	const firstParts = [first.inputTokens, first.cacheReadTokens, first.cacheWriteTokens,
		...(first.cacheWrite1hTokens === undefined ? [] : [first.cacheWrite1hTokens])];
	const counts = [...previousParts, ...firstParts];
	if (!counts.every((value) => isCount(value) && Number.isSafeInteger(value))) return null;
	const previousPrompt = previousParts.reduce<number>((sum, value) => sum + value!, 0);
	const input = first.inputTokens!;
	const read = first.cacheReadTokens!;
	const write = first.cacheWriteTokens!;
	const reusable = Math.min(previousPrompt, input + read + write);
	const fromWrite = Math.min(reusable, write);
	const fromInput = Math.min(reusable - fromWrite, input);
	const warmWrite = write - fromWrite;
	const warm: CallUsage = {
		...first,
		inputTokens: input - fromInput,
		cacheReadTokens: read + fromWrite + fromInput,
		cacheWriteTokens: warmWrite,
		...(first.cacheWrite1hTokens !== undefined && write > 0
			? { cacheWrite1hTokens: Math.min(warmWrite, Math.round(first.cacheWrite1hTokens * warmWrite / write)) } : {}),
	};
	for (const [pricer, apiRate] of [[price, false], [apiRatePrice, true]] as const) {
		const actual = pricer(first, model);
		if (actual === null) continue;
		const warmCost = pricer(warm, model);
		if (warmCost === null) return null;
		return { cost: Math.max(0, actual - warmCost), apiRate };
	}
	return null;
}

export function jobCost(job: Pick<JobRecord, "usage">, price: CallPricer): number | null {
	const usage = job.usage;
	if (!usage || isSubscriptionModel(usage.model)) return null;
	if (usage.calls && usage.calls.length === usage.steps) {
		return turnCost({ model: usage.model, steps: usage.calls }, price);
	}
	// An old one-call job is fully reconstructible from its total. For a
	// multi-call job, the server resolver decides whether aggregate pricing
	// is safe for this model (tiered models need the lost per-call sizes).
	return price(usage, usage.model);
}

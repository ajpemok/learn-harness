/** Read-time API-dollar estimates. Pi owns both rates and arithmetic.
 * Catalog resolution is key-independent; no provider dispatch/auth is needed.
 * Never mutate saved native messages: calculateCost mutates its usage.cost.
 */
import { calculateCost, type Usage } from "@earendil-works/pi-ai";
import { piModels } from "../agent/models.ts";
import { CUSTOM_PROVIDER } from "../core/auth-keys.ts";
import { CLAUDE_CODE_PROVIDER } from "../core/contracts/claude-code.ts";
import { ANTIGRAVITY_PROVIDER } from "../core/contracts/antigravity.ts";
import type { CallUsage, ChatRecord, JobRecord, TurnUsage } from "../core/contracts.ts";
import { isSubscriptionModel, sessionCost as foldSessionCost, turnCost as foldTurnCost, jobCost as foldJobCost } from "../core/prices.ts";

function catalogModel(id: string) {
	const colon = id.indexOf(":");
	// Native CLI routing determines billing. Adapter zero-rate placeholders
	// must never become an apparent $0 estimate or subscription classification.
	if (colon < 0 || isSubscriptionModel(id) || [CLAUDE_CODE_PROVIDER, ANTIGRAVITY_PROVIDER, CUSTOM_PROVIDER.id].includes(id.slice(0, colon))) return undefined;
	return piModels().getModel(id.slice(0, colon), id.slice(colon + 1));
}

export function callCost(call: Partial<CallUsage>, modelId: string): number | null {
	const model = catalogModel(modelId);
	if (!model || call.inputTokens === undefined || call.outputTokens === undefined) return null;
	const input = call.inputTokens;
	const output = call.outputTokens;
	const cacheRead = call.cacheReadTokens ?? 0;
	const cacheWrite = call.cacheWriteTokens ?? 0;
	const cacheWrite1h = call.cacheWrite1hTokens ?? 0;
	if ([input, output, cacheRead, cacheWrite, cacheWrite1h].some((v) => !Number.isFinite(v) || v < 0) || cacheWrite1h > cacheWrite) return null;
	// Old records discarded this split. Only price them if it cannot affect
	// the result; do not invent short-retention precision from a missing field.
	if (cacheWrite > 0 && call.cacheWrite1hTokens === undefined &&
		[model.cost, ...(model.cost.tiers ?? [])].some((rate) => rate.cacheWrite !== 2 * rate.input)) return null;
	const usage: Usage = {
		input, output, cacheRead, cacheWrite, cacheWrite1h,
		totalTokens: input + output + cacheRead + cacheWrite,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const total = calculateCost(model, usage).total;
	return Number.isFinite(total) && total >= 0 ? total : null;
}

export function turnCost(turn: TurnUsage): number | null {
	return foldTurnCost(turn, callCost);
}
/** Subscription and CLI routes mapped to the API provider that sells the
 * same model ids. GitHub Copilot and custom providers have no mapping. */
const API_RATE_PROVIDERS = new Map([
	["chatgpt", "openai"],
	[CLAUDE_CODE_PROVIDER, "anthropic"],
	["xai-subscription", "xai"],
]);

/** The newest model id in `ids` for a family name such as "opus". Only ids
 * shaped `claude-<family>-<major>` or `claude-<family>-<major>-<minor>` with
 * a one- or two-digit minor count, so dated ids are skipped. A missing minor
 * reads as 0. The highest (major, minor) pair wins. Undefined when no id
 * matches. */
export function newestFamilyModel(family: string, ids: readonly string[]): string | undefined {
	// A family is one lowercase word. "sonnet-4" would otherwise match
	// claude-sonnet-4-5 with 5 read as the major version.
	if (!/^[a-z]+$/.test(family)) return undefined;
	const pattern = new RegExp(`^claude-${family}-(\\d+)(?:-(\\d{1,2}))?$`);
	let best: { id: string; major: number; minor: number } | undefined;
	for (const id of ids) {
		const match = pattern.exec(id);
		if (!match) continue;
		const major = Number(match[1]);
		const minor = Number(match[2] ?? 0);
		if (!best || major > best.major || (major === best.major && minor > best.minor)) best = { id, major, minor };
	}
	return best?.id;
}

/** Prices a subscription or CLI call at its API provider's rates. Only the
 * cold-turn extra cost uses this; billing totals keep callCost. Claude Code
 * saves short names such as "opus"; a name that is not an Anthropic
 * catalogue id is priced at the newest Anthropic model of that family. */
function apiRateCost(call: Partial<CallUsage>, modelId: string): number | null {
	const colon = modelId.indexOf(":");
	const route = modelId.slice(0, colon);
	const provider = colon < 0 ? undefined : API_RATE_PROVIDERS.get(route);
	if (!provider) return null;
	let id: string | undefined = modelId.slice(colon + 1);
	if (route === CLAUDE_CODE_PROVIDER && !piModels().getModel(provider, id)) {
		id = newestFamilyModel(id, piModels().getModels(provider).map((model) => model.id));
	}
	return id === undefined ? null : callCost(call, `${provider}:${id}`);
}

export function sessionCost(record: Pick<ChatRecord, "turns" | "messages">) {
	return foldSessionCost(record, callCost, apiRateCost);
}
export function jobCost(job: Pick<JobRecord, "usage">): number | null {
	const usage = job.usage;
	if (!usage || usage.steps < 1) return null;
	const hasCalls = usage.calls?.length === usage.steps;
	if (!hasCalls && usage.steps > 1 && catalogModel(usage.model)?.cost.tiers?.length) return null;
	return foldJobCost(job, callCost);
}

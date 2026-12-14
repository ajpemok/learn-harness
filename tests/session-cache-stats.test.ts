import assert from "node:assert/strict";
import { test } from "node:test";
import { callCost, newestFamilyModel, sessionCost } from "../src/server/pricing.ts";
import { sessionCost as foldSessionCost } from "../src/core/prices.ts";
import type { CallUsage, ChatRecord, TurnUsage } from "../src/core/contracts.ts";
import type { LhMessage } from "../src/core/native-messages.ts";

const MODEL = "anthropic:claude-sonnet-4-6";

const step = (over: Partial<CallUsage> = {}): CallUsage => ({
	inputTokens: 500, outputTokens: 100, cacheReadTokens: 0,
	cacheWriteTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 0, ...over,
});
let next = 0;
const turn = (steps: CallUsage[], over: Partial<TurnUsage> = {}): TurnUsage => ({
	id: `turn-${++next}`, messageId: `message-${next}`, at: "2026-11-29T00:00:00Z", model: MODEL, steps, ...over,
});
const warm = (over: Partial<CallUsage> = {}) => turn([step({ cacheReadTokens: 9_000, cacheWriteTokens: 1_000, ...over })]);
const cold = (over: Partial<CallUsage> = {}) => turn([step({ cacheWriteTokens: 9_000, ...over })]);
const marker = (id: string): LhMessage => ({ id, role: "custom", customType: "compaction", content: "", display: true, timestamp: 0 }) as LhMessage;
const stats = (turns: TurnUsage[], messages: LhMessage[] = []) => sessionCost({ turns, messages } as Pick<ChatRecord, "turns" | "messages">);
const near = (actual: number | null, expected: number) => {
	assert.notEqual(actual, null);
	assert.ok(Math.abs(actual! - expected) < 1e-12, `${actual} is not ${expected}`);
};

test("a session with no cache activity has no eligible turns", () => {
	assert.deepEqual(stats([]).cache, { coldTurns: 0, eligibleTurns: 0, extraCost: 0, apiRateEstimate: false, refreshes: 0, refreshCost: 0 });
	assert.equal(stats([turn([step()]), turn([step()])]).cache.eligibleTurns, 0, "no earlier turn read or wrote the cache");
});

test("the first real turn is never eligible", () => {
	assert.equal(stats([warm()]).cache.eligibleTurns, 0);
	assert.equal(stats([warm(), warm()]).cache.eligibleTurns, 1);
});

test("a model change makes the turn ineligible", () => {
	assert.equal(stats([warm(), cold()]).cache.eligibleTurns, 1);
	const changed = { ...cold(), model: "anthropic:claude-opus-4-5" };
	assert.equal(stats([warm(), changed]).cache.eligibleTurns, 0);
});

test("a compaction entry between two real turns makes the later turn ineligible", () => {
	const summary = turn([step({ cacheReadTokens: 9_000 })], { messageId: "marker" });
	assert.equal(stats([warm(), summary, cold()], [marker("marker")]).cache.eligibleTurns, 0);
	assert.equal(stats([warm(), summary, cold(), cold()], [marker("marker")]).cache.eligibleTurns, 1, "the chain restarts after the compaction");
	assert.equal(stats([warm(), summary, cold()]).cache.eligibleTurns, 2, "without the marker the entry is a real turn");
});

test("the first step must report input, cache reads and cache writes as valid counts", () => {
	for (const field of ["inputTokens", "cacheReadTokens", "cacheWriteTokens"] as const) {
		for (const value of [undefined, -1, NaN, Infinity]) {
			assert.equal(stats([warm(), cold({ [field]: value })]).cache.eligibleTurns, 0, `${field} ${value}`);
		}
	}
	assert.equal(stats([warm(), turn([])]).cache.eligibleTurns, 0, "a turn without steps");
	const laterStepInvalid = turn([step({ cacheReadTokens: 9_000 }), step({ inputTokens: undefined })]);
	assert.equal(stats([warm(), laterStepInvalid]).cache.eligibleTurns, 1, "only the first step is checked");
});

test("an earlier real turn must have read or written the cache in some step", () => {
	const laterStepWrites = turn([step(), step({ cacheWriteTokens: 1 })]);
	assert.equal(stats([laterStepWrites, cold()]).cache.eligibleTurns, 1);
	const readOnly = turn([step({ cacheReadTokens: 1 })]);
	assert.equal(stats([readOnly, cold()]).cache.eligibleTurns, 1);
	assert.equal(stats([turn([step()]), turn([step()]), warm()]).cache.eligibleTurns, 0, "the warm turn itself does not count");
	const refresh = turn([step({ cacheReadTokens: 9_000 })], { kind: "cache-refresh" });
	assert.equal(stats([turn([step()]), refresh, turn([step()])]).cache.eligibleTurns, 0, "refresh entries do not count as earlier cache use");
});

test("consecutive compaction entries break the chain once", () => {
	const summaries = [turn([step({ cacheReadTokens: 9_000 })], { messageId: "m1" }), turn([step()], { messageId: "m2" })];
	const markers = [marker("m1"), marker("m2")];
	assert.equal(stats([warm(), ...summaries, cold()], markers).cache.eligibleTurns, 0);
	assert.equal(stats([warm(), ...summaries, cold(), cold()], markers).cache.eligibleTurns, 1);
});

test("cache activity in a compaction entry does not count as earlier cache use", () => {
	const summary = turn([step({ cacheReadTokens: 9_000, cacheWriteTokens: 1_000 })], { messageId: "marker" });
	const result = stats([turn([step()]), summary, turn([step()]), cold()], [marker("marker")]).cache;
	assert.equal(result.eligibleTurns, 0);
});

test("earlier cache evidence must be finite and above zero", () => {
	for (const value of [Infinity, NaN, -1, 0]) {
		assert.equal(stats([turn([step({ cacheReadTokens: value })]), cold()]).cache.eligibleTurns, 0, `read ${value}`);
		assert.equal(stats([turn([step({ cacheWriteTokens: value })]), cold()]).cache.eligibleTurns, 0, `write ${value}`);
	}
});

test("refresh entries between two real turns are skipped, not a break", () => {
	const refresh = turn([step({ cacheReadTokens: 9_000 })], { kind: "cache-refresh", model: "anthropic:claude-opus-4-5" });
	const result = stats([warm(), refresh, cold()]).cache;
	assert.equal(result.eligibleTurns, 1);
	assert.equal(result.coldTurns, 1);
});

test("an eligible turn is cold only when its first step read exactly zero", () => {
	const result = stats([warm(), cold(), warm({ cacheReadTokens: 1 }), turn([step(), step({ cacheReadTokens: 5_000 })])]).cache;
	assert.equal(result.eligibleTurns, 3);
	assert.equal(result.coldTurns, 2);
});

test("extra cost moves the shared prompt from cache writes first, keeping the one-hour share in proportion", () => {
	const previous = turn([step(), step({ inputTokens: 100, cacheReadTokens: 9_000, cacheWriteTokens: 1_000 })]);
	const first = step({ inputTokens: 500, cacheWriteTokens: 12_000, cacheWrite1hTokens: 6_000 });
	const result = stats([previous, turn([first, step()])]).cache;
	// Shared prompt: min(10,100, 12,500) = 10,100, all taken from writes.
	const counterfactual = step({ inputTokens: 500, cacheReadTokens: 10_100, cacheWriteTokens: 1_900, cacheWrite1hTokens: 950 });
	near(result.extraCost, callCost(first, MODEL)! - callCost(counterfactual, MODEL)!);
	// Sonnet 4.5: $3 input, $3.75 five-minute write, $6 one-hour write, $0.30 read per million.
	near(result.extraCost, (5_050 * 3.75 + 5_050 * 6 - 10_100 * 0.3) / 1e6);
	assert.equal(result.apiRateEstimate, false);
});

test("extra cost takes the remainder from fresh input once writes run out", () => {
	const previous = turn([step({ inputTokens: 1_000, cacheReadTokens: 4_000 })]);
	const first = step({ inputTokens: 8_000, cacheWriteTokens: 1_000 });
	const result = stats([previous, turn([first])]).cache;
	near(result.extraCost, callCost(first, MODEL)! - callCost(step({ inputTokens: 4_000, cacheReadTokens: 5_000 }), MODEL)!);
	near(result.extraCost, (4_000 * 3 + 1_000 * 3.75 - 5_000 * 0.3) / 1e6);
});

test("the one-hour share is rounded", () => {
	const previous = turn([step({ inputTokens: 0, cacheReadTokens: 1 })]);
	const first = step({ inputTokens: 0, cacheWriteTokens: 3, cacheWrite1hTokens: 3 });
	const result = stats([previous, turn([first])]).cache;
	near(result.extraCost, callCost(first, MODEL)! - callCost(step({ inputTokens: 0, cacheReadTokens: 1, cacheWriteTokens: 2, cacheWrite1hTokens: 2 }), MODEL)!);
	// 1 x 2 / 3 rounds to 1; 2 x 2 / 3 rounds to 1.
	const rounded = step({ inputTokens: 0, cacheWriteTokens: 3, cacheWrite1hTokens: 1 });
	near(stats([previous, turn([rounded])]).cache.extraCost,
		callCost(rounded, MODEL)! - callCost(step({ inputTokens: 0, cacheReadTokens: 1, cacheWriteTokens: 2, cacheWrite1hTokens: 1 }), MODEL)!);
	const down = step({ inputTokens: 0, cacheWriteTokens: 3, cacheWrite1hTokens: 2 });
	near(stats([previous, turn([down])]).cache.extraCost,
		callCost(down, MODEL)! - callCost(step({ inputTokens: 0, cacheReadTokens: 1, cacheWriteTokens: 2, cacheWrite1hTokens: 1 }), MODEL)!);
});

test("extra cost sums over cold turns", () => {
	const previous = turn([step({ inputTokens: 1_000, cacheReadTokens: 4_000 })]);
	const a = step({ inputTokens: 8_000 });
	const result = stats([previous, turn([a]), turn([a])]).cache;
	assert.equal(result.coldTurns, 2);
	const each = callCost(a, MODEL)! - callCost(step({ inputTokens: 3_000, cacheReadTokens: 5_000 }), MODEL)!;
	near(result.extraCost, each + (callCost(a, MODEL)! - callCost(step({ inputTokens: 0, cacheReadTokens: 8_000 }), MODEL)!));
	assert.equal(stats([warm(), cold({ inputTokens: 0, cacheWriteTokens: 0 })]).cache.extraCost, 0, "an empty prompt costs nothing extra");
});

test("extra cost is null when any cold turn cannot be priced", () => {
	const unknown = "unknown:model";
	assert.equal(stats([warm(), cold()].map((entry) => ({ ...entry, model: unknown }))).cache.extraCost, null);
	assert.equal(stats([warm(), cold({ outputTokens: undefined })]).cache.extraCost, null);
	assert.equal(stats([warm({ cacheWriteTokens: -1 }), cold()]).cache.extraCost, null, "an invalid previous prompt");
	assert.equal(stats([warm(), cold(), { ...warm(), model: unknown }, { ...cold(), model: unknown }]).cache.extraCost, null,
		"one unpriced cold turn hides the total");
});

test("a missing count in the previous request leaves the cold turn unpriced", () => {
	for (const field of ["inputTokens", "cacheReadTokens", "cacheWriteTokens"] as const) {
		const result = stats([warm({ [field]: undefined }), cold()]).cache;
		assert.equal(result.eligibleTurns, 1, field);
		assert.equal(result.coldTurns, 1, field);
		assert.equal(result.extraCost, null, field);
	}
});

test("a previous real turn with no steps leaves the cold turn unpriced", () => {
	const result = stats([warm(), turn([]), cold()]).cache;
	assert.equal(result.eligibleTurns, 1);
	assert.equal(result.coldTurns, 1);
	assert.equal(result.extraCost, null);
});

test("a count that is not a whole number leaves the cold turn unpriced", () => {
	const cases: [string, TurnUsage[]][] = [
		["previous inputTokens", [warm({ inputTokens: 500.5 }), cold()]],
		["previous cacheReadTokens", [warm({ cacheReadTokens: 9_000.5 }), cold()]],
		["previous cacheWriteTokens", [warm({ cacheWriteTokens: 1_000.5 }), cold()]],
		["first inputTokens", [warm(), cold({ inputTokens: 500.5 })]],
		["first cacheWriteTokens", [warm(), cold({ cacheWriteTokens: 9_000.5 })]],
		["first cacheWrite1hTokens", [warm(), cold({ cacheWrite1hTokens: 0.5 })]],
		["first unsafe integer", [warm(), cold({ inputTokens: 2 ** 53 })]],
	];
	for (const [label, turns] of cases) {
		const result = stats(turns).cache;
		assert.equal(result.coldTurns, 1, label);
		assert.equal(result.extraCost, null, label);
	}
});

test("with whole-number counts the counterfactual prompt total equals the actual one", () => {
	const calls: Partial<CallUsage>[] = [];
	const record = (usage: Partial<CallUsage>) => { calls.push(usage); return 0; };
	const previous = turn([step({ inputTokens: 1_234, cacheReadTokens: 56_789, cacheWriteTokens: 4_321 })]);
	const first = step({ inputTokens: 98_765, cacheWriteTokens: 43_210, cacheWrite1hTokens: 12_345 });
	foldSessionCost({ turns: [previous, turn([first])], messages: [] }, () => null, record);
	assert.equal(calls.length, 2, "the actual and the counterfactual call");
	const [actual, counterfactual] = calls.map((call) => call.inputTokens! + call.cacheReadTokens! + call.cacheWriteTokens!);
	assert.equal(counterfactual, actual);
	assert.notDeepEqual(calls[1], calls[0], "tokens moved between buckets");
});

test("the actual and counterfactual prices use the same rate tier", () => {
	// Haiku 5.5 base: $0.10 input, $0.125 write, $0.01 read per million;
	// above 100,000 prompt tokens: $0.50 input, $0.625 write, $0.05 read.
	const tiered = "anthropic:claude-haiku-5-5";
	const previous = { ...turn([step({ inputTokens: 0, cacheReadTokens: 150_000 })]), model: tiered };
	const first = step({ inputTokens: 1_000, cacheWriteTokens: 150_000 });
	const result = stats([previous, { ...turn([first]), model: tiered }]).cache;
	near(result.extraCost, (150_000 * 0.625 - 150_000 * 0.05) / 1e6);
	near(result.extraCost, callCost(first, tiered)! - callCost(step({ inputTokens: 1_000, cacheReadTokens: 150_000 }), tiered)!);
});

test("a cold first step without the one-hour split is priced only when it has no cache writes", () => {
	const missing = stats([warm(), cold({ cacheWrite1hTokens: undefined })]).cache;
	assert.equal(missing.coldTurns, 1);
	assert.equal(missing.extraCost, null, "Sonnet 4.5 writes are not twice the input rate, so the split matters");
	const noWrites = step({ inputTokens: 9_500, cacheWrite1hTokens: undefined });
	near(stats([warm(), turn([noWrites])]).cache.extraCost,
		callCost(noWrites, MODEL)! - callCost(step({ inputTokens: 0, cacheReadTokens: 9_500 }), MODEL)!);
});

test("subscription and CLI cold turns are priced at API rates without changing billing totals", () => {
	const cases = [
		["chatgpt:gpt-5", "openai:gpt-5"],
		["claude-code:claude-sonnet-4-6", MODEL],
		["xai-subscription:grok-4.3", "xai:grok-4.3"],
	] as const;
	for (const [model, api] of cases) {
		const turns = [warm(), cold()].map((entry) => ({ ...entry, model }));
		const ordinary = stats(turns);
		const priced = stats(turns.map((entry) => ({ ...entry, model: api })));
		assert.equal(ordinary.cache.coldTurns, 1, model);
		near(ordinary.cache.extraCost, priced.cache.extraCost!);
		assert.equal(ordinary.cache.apiRateEstimate, true, model);
		assert.equal(priced.cache.apiRateEstimate, false, api);
		assert.equal(ordinary.cost, 0, `${model} spending is not converted to API dollars`);
		assert.deepEqual(ordinary.turnCosts, Object.fromEntries(turns.map((entry) => [entry.id, null])));
	}
	const plan = stats([warm(), cold()].map((entry) => ({ ...entry, model: "chatgpt:gpt-5" })));
	assert.equal(plan.subscription, 2);
	assert.deepEqual(plan.subscriptionProviders, ["ChatGPT"]);
	assert.equal(plan.unpriced, 0);
	const cli = stats([warm(), cold()].map((entry) => ({ ...entry, model: "claude-code:claude-sonnet-4-6" })));
	assert.equal(cli.unpriced, 2);
	assert.equal(cli.subscription, undefined);
});

test("routes without an API mapping or catalogue entry stay unpriced", () => {
	for (const model of ["github-copilot-subscription:gpt-5", "custom:gpt-5", "claude-code:no-such-family", "chatgpt:no-such-model"]) {
		const result = stats([warm(), cold()].map((entry) => ({ ...entry, model }))).cache;
		assert.equal(result.coldTurns, 1, model);
		assert.equal(result.extraCost, null, model);
		assert.equal(result.apiRateEstimate, false, model);
	}
});

test("a Claude Code short name selects the newest model id of its family", () => {
	const ids = ["claude-opus-4-5", "claude-opus-4-5-20251101", "claude-opus-4-12", "claude-opus-5", "claude-opus-5-1",
		"claude-sonnet-4", "claude-sonnet-3-9", "claude-haiku-4-5-20251001"];
	assert.equal(newestFamilyModel("opus", ids), "claude-opus-5-1");
	assert.equal(newestFamilyModel("sonnet", ids), "claude-sonnet-4", "a major-only id reads as minor 0");
	assert.equal(newestFamilyModel("haiku", ids), undefined, "dated ids are skipped");
	assert.equal(newestFamilyModel("fable", ids), undefined, "an unknown family");
	assert.equal(newestFamilyModel("opus", ["claude-opus-4-12", "claude-opus-4-9"]), "claude-opus-4-12", "minor versions compare as numbers");
	assert.equal(newestFamilyModel("sonnet-4", ["claude-sonnet-4-5"]), undefined, "a family is one lowercase word");
});

test("a Claude Code short name is priced at API rates as the newest catalogue model of its family", () => {
	const turns = [warm(), cold()].map((entry) => ({ ...entry, model: "claude-code:opus" }));
	const cli = stats(turns);
	const api = stats(turns.map((entry) => ({ ...entry, model: "anthropic:claude-opus-5-5" })));
	assert.equal(cli.cache.coldTurns, 1);
	assert.notEqual(api.cache.extraCost, null);
	near(cli.cache.extraCost, api.cache.extraCost!);
	assert.equal(cli.cache.apiRateEstimate, true);
	assert.equal(cli.cost, 0);
	assert.equal(cli.unpriced, 2);
	assert.equal(cli.subscription, undefined);
	assert.deepEqual(cli.turnCosts, Object.fromEntries(turns.map((entry) => [entry.id, null])));
});

test("refresh entries are counted and priced, add to cost, and never count as unpriced or subscription turns", () => {
	const refresh = (model = MODEL) => turn([step({ cacheReadTokens: 9_000 })], { kind: "cache-refresh", model });
	const r1 = refresh();
	const r2 = refresh();
	const real = warm();
	const result = stats([real, r1, r2]);
	assert.equal(result.cache.refreshes, 2);
	near(result.cache.refreshCost, 2 * callCost(r1.steps[0]!, MODEL)!);
	near(result.cost, callCost(real.steps[0]!, MODEL)! + result.cache.refreshCost!);
	assert.equal(result.unpriced, 0);

	const mixed = stats([real, refresh(), refresh("chatgpt:gpt-5"), refresh("unknown:model")]);
	assert.equal(mixed.cache.refreshes, 3);
	assert.equal(mixed.cache.refreshCost, null);
	near(mixed.cost, callCost(real.steps[0]!, MODEL)! + callCost(r1.steps[0]!, MODEL)!);
	assert.equal(mixed.unpriced, 0);
	assert.equal(mixed.subscription, undefined);
	assert.equal(mixed.subscriptionProviders, undefined);
	assert.equal(stats([real]).cache.refreshCost, 0);
});

test("compaction attempt entries add to cost when priced and count as nothing else", () => {
	const attempt = (model = MODEL) => turn([step({ cacheReadTokens: 9_000 })], { kind: "compaction-attempt", model });
	const a1 = attempt();
	const real = warm();
	const result = stats([real, a1]);
	near(result.cost, callCost(real.steps[0]!, MODEL)! + callCost(a1.steps[0]!, MODEL)!);
	assert.equal(result.cache.refreshes, 0);
	assert.equal(result.cache.refreshCost, 0);
	assert.equal(result.unpriced, 0);
	assert.notEqual(result.turnCosts[a1.id], null, "the entry is still priced on its own");

	const mixed = stats([real, attempt("chatgpt:gpt-5"), attempt("unknown:model")]);
	near(mixed.cost, callCost(real.steps[0]!, MODEL)!);
	assert.equal(mixed.unpriced, 0);
	assert.equal(mixed.subscription, undefined);
	assert.equal(mixed.subscriptionProviders, undefined);
	assert.equal(mixed.cache.refreshes, 0);
});

test("compaction attempt entries between two real turns are skipped, not a break, and are not earlier cache use", () => {
	const attempt = turn([step({ cacheReadTokens: 9_000 })], { kind: "compaction-attempt", model: "anthropic:claude-opus-4-5" });
	const result = stats([warm(), attempt, cold()]).cache;
	assert.equal(result.eligibleTurns, 1);
	assert.equal(result.coldTurns, 1);
	assert.equal(stats([turn([step()]), attempt, turn([step()])]).cache.eligibleTurns, 0);
});

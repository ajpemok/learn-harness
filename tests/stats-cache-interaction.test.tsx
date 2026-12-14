import React, { act, useRef } from "react";
import assert from "node:assert/strict";
import test from "node:test";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { StatsBar } from "../components/stats-bar.tsx";
import { InteractionLayersProvider, useInteractionLayer } from "../components/interaction-layers.tsx";
import { SurfaceRegion, usePageSurfaceBoundary } from "../components/plugin-surfaces.tsx";
import { INTERACTION_LAYER_Z_BASE } from "../components/host-dialog.tsx";
import type { ModelCatalogResponse, SessionPricing, TurnUsage } from "../src/core/index.ts";
import type { ChatRecord } from "../src/core/contracts.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import { callCost, sessionCost } from "../src/server/pricing.ts";
import { formatUsd } from "../components/usage-format.ts";

(globalThis as Record<string, unknown>).React = React;
const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, { window: dom.window, document: dom.document, Element: dom.window.Element,
	HTMLElement: dom.window.HTMLElement, CustomEvent: dom.window.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true });

function NewerView() {
	const ref = useRef<HTMLDivElement>(null);
	const layer = useInteractionLayer({ kind: "view", enabled: true, rootRef: ref });
	return <div ref={ref} data-testid="newer-view" style={{ zIndex: INTERACTION_LAYER_Z_BASE + layer.order }}>Newer session view</div>;
}

function SessionStatsFixture({ turns, view }: { turns: TurnUsage[]; view: boolean }) {
	const bodyRef = useRef<HTMLDivElement>(null);
	const target = usePageSurfaceBoundary({ active: true, viewKey: "fixture", bodyRef });
	return <div ref={bodyRef} data-testid="session-body">
		<div data-testid="native-body"><StatsBar chatId="fixture" turns={turns} contextTokens={42_000} portalHostRef={bodyRef} /></div>
		<SurfaceRegion target={target}>{view && <NewerView />}</SurfaceRegion>
	</div>;
}

test("cache hit rate appears only inside expanded session stats, follows the session log, and needs no pricing", async () => {
	const originalFetch = globalThis.fetch;
	const catalog: ModelCatalogResponse = { models: [], providers: [], defaults: null,
		slots: { strong: null, cheap: null, vision: null }, rolePins: {} as ModelCatalogResponse["rolePins"] };
	globalThis.fetch = async (input) => {
		if (input === "/api/models") return Response.json(catalog);
		if (input === "/api/settings") return Response.json({ settings: { models: {} } });
		if (input === "/api/chats/fixture") return Response.json({ settings: {} });
		throw new Error(`unexpected fixture request ${String(input)}`);
	};
	const host = document.createElement("div"); document.body.append(host);
	const root = createRoot(host);
	const turn = (read: number | undefined, write: number | undefined = 0): TurnUsage => ({
		id: "turn", messageId: "message", at: "2026-10-30T00:00:00Z", model: "unknown:unpriced",
		steps: [{ inputTokens: 100, outputTokens: 100_000, cacheReadTokens: read,
			cacheWriteTokens: write, reasoningTokens: 90_000 }],
	});
	const render = (turns: TurnUsage[], view = false) => root.render(<InteractionLayersProvider><SessionStatsFixture turns={turns} view={view} /></InteractionLayersProvider>);
	const statsDetail = () => document.querySelector('[data-testid="stats-detail"]');
	const cacheRow = () => statsDetail()?.querySelector('[data-testid="stats-cache-hit-rate"]') ?? null;
	const summary = () => host.querySelector<HTMLButtonElement>('[data-testid="stats-summary"]')!;
	try {
		await act(async () => render([turn(900)]));
		const collapsedSummary = summary().textContent;
		assert.equal(collapsedSummary, "42k·—");
		assert.equal(cacheRow(), null);
		assert(!host.textContent?.includes("Cache hit rate"), "no new chip in the collapsed bar");

		await act(async () => summary().click());
		const detail = statsDetail()!;
		assert.equal(cacheRow()?.textContent, "Cache hit rate90.0%");
		assert(detail.contains(cacheRow()));
		assert.equal(detail.parentElement, host.querySelector('[data-testid="session-body"]'), "portal stays in the session's local paint stratum");
		await act(async () => cacheRow()!.dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true })));
		assert.equal(statsDetail(), detail, "pointerdown inside the portaled panel stays open");
		const labels = [...detail.querySelectorAll(".flex.justify-between > span:first-child")].map((el) => el.textContent);
		assert.deepEqual(labels.slice(0, 3), ["Context (last call)", "Total cost", "Cache hit rate"]);
		assert.equal(summary().textContent, collapsedSummary);

		// A view may open asynchronously with no outside pointerdown. It must
		// cover the stats portal as well as its originating native controls.
		await act(async () => render([turn(900)], true));
		assert.equal(statsDetail(), detail);
		assert(detail.hasAttribute("inert"));
		assert.equal(detail.getAttribute("aria-hidden"), "true");
		assert(summary().closest('[inert]'));
		const foreground = host.querySelector<HTMLElement>('[data-testid="newer-view"]')!;
		assert(Number(foreground.style.zIndex) > Number((detail as HTMLElement).style.zIndex));
		await act(async () => render([turn(900)]));
		assert.equal(statsDetail(), detail);
		assert(!detail.hasAttribute("inert"));
		assert(!detail.hasAttribute("aria-hidden"));

		await act(async () => render([turn(900), { ...turn(0), id: "second", messageId: "second" }]));
		assert.equal(cacheRow()?.textContent, "Cache hit rate81.8%", "session totals, not the last request or mean percentages");
		assert.equal(summary().textContent, collapsedSummary);

		for (const turns of [[], [turn(undefined, undefined)], [turn(0)], [turn(0, 900)]]) {
			await act(async () => render(turns));
			assert.equal(cacheRow(), null, "unknown, empty, all-zero and write-only records stay hidden even while expanded");
		}
		await act(async () => render([turn(900)]));
		assert.equal(cacheRow()?.textContent, "Cache hit rate90.0%");
		await act(async () => summary().click());
		assert.equal(statsDetail(), null);
		assert.equal(cacheRow(), null);
		assert.equal(summary().textContent, collapsedSummary);

		await act(async () => summary().click());
		await act(async () => summary().dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true })));
		assert(statsDetail(), "pointerdown on the toggle stays inside");
		await act(async () => host.querySelector('[data-testid="stats-model"]')!.dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true })));
		assert.equal(statsDetail(), null, "the sibling model control counts as outside");
		assert.equal(summary().getAttribute("aria-expanded"), "false");

		await act(async () => summary().click());
		await act(async () => document.body.dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true })));
		assert.equal(statsDetail(), null, "outside pointer closes the portal");

		await act(async () => summary().click());
		const escape = new dom.window.Event("keydown", { bubbles: true, cancelable: true });
		Object.assign(escape, { key: "Escape" });
		await act(async () => summary().dispatchEvent(escape));
		assert.equal(statsDetail(), null, "Escape closes the portal via the interaction layer");
		assert(escape.defaultPrevented);
		assert.equal(summary().getAttribute("aria-expanded"), "false");
	} finally {
		await act(async () => root.unmount()); host.remove(); globalThis.fetch = originalFetch;
	}
});

test("cold cache and refresh rows sit below the hit rate, follow their visibility rules, and refreshes stay out of the Turns list", async () => {
	const originalFetch = globalThis.fetch;
	const catalog: ModelCatalogResponse = { models: [], providers: [], defaults: null,
		slots: { strong: null, cheap: null, vision: null }, rolePins: {} as ModelCatalogResponse["rolePins"] };
	globalThis.fetch = async (input) => {
		if (input === "/api/models") return Response.json(catalog);
		if (input === "/api/settings") return Response.json({ settings: { models: {} } });
		if (input === "/api/chats/fixture") return Response.json({ settings: {} });
		throw new Error(`unexpected fixture request ${String(input)}`);
	};
	const host = document.createElement("div"); document.body.append(host);
	const root = createRoot(host);
	const turn = (id: string, over: Partial<TurnUsage> = {}): TurnUsage => ({
		id, messageId: id, at: "2026-11-29T00:00:00Z", model: "anthropic:claude-sonnet-4-6",
		steps: [{ inputTokens: 100, outputTokens: 10, cacheReadTokens: 900, cacheWriteTokens: 0, reasoningTokens: 0 }], ...over,
	});
	const turns = [turn("a"), turn("refresh", { kind: "cache-refresh" }), turn("b")];
	const cache = { coldTurns: 3, eligibleTurns: 12, extraCost: 1.37, apiRateEstimate: false, refreshes: 6, refreshCost: 0.31 };
	const pricing = (over: Partial<SessionPricing["cache"]> = {}): SessionPricing => ({
		cost: 2, unpriced: 0, turnCosts: { a: 0.5, refresh: 0.25, b: 1.25 }, cache: { ...cache, ...over },
	});
	const render = (value: SessionPricing | undefined) => root.render(<InteractionLayersProvider><StatsBar chatId="fixture" turns={turns} contextTokens={42_000} pricing={value} /></InteractionLayersProvider>);
	const row = (id: string) => document.querySelector(`[data-testid="${id}"]`)?.textContent ?? null;
	try {
		await act(async () => render(pricing()));
		await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="stats-summary"]')!.click());
		const detail = document.querySelector('[data-testid="stats-detail"]')!;
		const labels = [...detail.querySelectorAll(".flex.justify-between > span:first-child")].map((el) => el.textContent);
		assert.deepEqual(labels.slice(2, 6), ["Cache hit rate", "Cold cache turns", "Extra cost", "Cache refreshes"]);
		assert.equal(row("stats-cold-turns"), "Cold cache turns3 of 12");
		assert.equal(row("stats-cold-extra-cost"), "Extra cost~$1.37", "the extra cost is marked as an estimate");
		assert.equal(row("stats-cache-refreshes"), "Cache refreshes6 · $0.3100");
		const items = [...detail.querySelectorAll("li")].map((el) => el.textContent);
		assert.equal(items.length, 2, "the refresh entry is not listed");
		assert.match(items[0]!, /^#1 · .*\$0\.5000$/);
		assert.match(items[1]!, /^#2 · .*\$1\.25$/);
		assert.equal(host.querySelector('[data-testid="stats-cost"]')?.textContent, "$2.00", "refresh spending is in the total");

		await act(async () => render(pricing({ apiRateEstimate: true, refreshCost: null })));
		assert.equal(row("stats-cold-extra-cost"), "Extra cost~$1.37 at API rates");
		assert.equal(row("stats-cache-refreshes"), "Cache refreshes6");

		await act(async () => render(pricing({ extraCost: null })));
		assert.equal(row("stats-cold-turns"), "Cold cache turns3 of 12");
		assert.equal(row("stats-cold-extra-cost"), null, "an unpriced extra cost is hidden");

		await act(async () => render(pricing({ coldTurns: 0, extraCost: 0 })));
		assert.equal(row("stats-cold-turns"), "Cold cache turns0 of 12");
		assert.equal(row("stats-cold-extra-cost"), null, "no cold turns, no extra cost row");

		await act(async () => render(pricing({ coldTurns: 0, eligibleTurns: 0, extraCost: 0, refreshes: 0, refreshCost: 0 })));
		for (const id of ["stats-cold-turns", "stats-cold-extra-cost", "stats-cache-refreshes"]) assert.equal(row(id), null, id);

		await act(async () => render(undefined));
		for (const id of ["stats-cold-turns", "stats-cold-extra-cost", "stats-cache-refreshes"]) assert.equal(row(id), null, `${id} without pricing`);
	} finally {
		await act(async () => root.unmount()); host.remove(); globalThis.fetch = originalFetch;
	}
});

test("the cost shows dollars when only refresh entries are priced", async () => {
	const originalFetch = globalThis.fetch;
	const catalog: ModelCatalogResponse = { models: [], providers: [], defaults: null,
		slots: { strong: null, cheap: null, vision: null }, rolePins: {} as ModelCatalogResponse["rolePins"] };
	globalThis.fetch = async (input) => {
		if (input === "/api/models") return Response.json(catalog);
		if (input === "/api/settings") return Response.json({ settings: { models: {} } });
		if (input === "/api/chats/fixture") return Response.json({ settings: {} });
		throw new Error(`unexpected fixture request ${String(input)}`);
	};
	const host = document.createElement("div"); document.body.append(host);
	const root = createRoot(host);
	const MODEL = "anthropic:claude-sonnet-4-6";
	const call = { inputTokens: 100, outputTokens: 10, cacheReadTokens: 900, cacheWriteTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 0 };
	const entry = (id: string, over: Partial<TurnUsage> = {}): TurnUsage => ({
		id, messageId: id, at: "2026-11-29T00:00:00Z", model: MODEL, steps: [call], ...over,
	});
	const marker = (id: string): LhMessage => ({ id, role: "custom", customType: "compaction", content: "", display: true, timestamp: 0 }) as LhMessage;
	const render = (turns: TurnUsage[], messages: LhMessage[] = []) => {
		const pricing = sessionCost({ turns, messages } as Pick<ChatRecord, "turns" | "messages">);
		root.render(<InteractionLayersProvider><StatsBar chatId="fixture" turns={turns} contextTokens={42_000} pricing={pricing} /></InteractionLayersProvider>);
	};
	const row = (id: string) => document.querySelector(`[data-testid="${id}"]`)?.textContent ?? null;
	const one = callCost(call, MODEL)!;
	try {
		await act(async () => render([entry("refresh", { kind: "cache-refresh" })]));
		await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="stats-summary"]')!.click());
		assert.equal(row("stats-cost"), formatUsd(one), "a refresh-only log");
		assert.equal(row("stats-cache-refreshes"), `Cache refreshes1 · ${formatUsd(one)}`);
		assert.equal(document.querySelectorAll("li").length, 0, "refreshes are not turns");
		assert.equal(row("stats-cold-turns"), null);

		await act(async () => render([entry("r1", { kind: "cache-refresh" }), entry("r2", { kind: "cache-refresh", model: "unknown:model" })]));
		assert.equal(row("stats-cost"), formatUsd(one), "one priced refresh beside an unpriced one");
		assert.equal(row("stats-cache-refreshes"), "Cache refreshes2");

		await act(async () => render([entry("summary")], [marker("summary")]));
		assert.equal(row("stats-cost"), formatUsd(one), "a compaction-only log");
		assert.equal(document.querySelectorAll("li").length, 1);
		for (const id of ["stats-cold-turns", "stats-cold-extra-cost", "stats-cache-refreshes"]) assert.equal(row(id), null, id);

		await act(async () => render([entry("plan", { model: "chatgpt:gpt-5" }), entry("refresh", { kind: "cache-refresh" })]));
		assert.equal(row("stats-cost"), `${formatUsd(one)} + ChatGPT`, "a subscription session with a priced refresh");
		assert.equal(row("stats-cache-refreshes"), `Cache refreshes1 · ${formatUsd(one)}`);
		assert.equal(document.querySelectorAll("li").length, 1);

		await act(async () => render([entry("attempt", { kind: "compaction-attempt" })]));
		assert.equal(row("stats-cost"), formatUsd(one), "an attempt-only log shows its cost");
		assert.equal(document.querySelectorAll("li").length, 0, "an attempt is not a turn");
		for (const id of ["stats-cold-turns", "stats-cold-extra-cost", "stats-cache-refreshes"]) assert.equal(row(id), null, `${id} for an attempt`);
		assert.equal([...document.querySelectorAll('[data-testid="stats-detail"] span')].some((el) => el.textContent === "Unpriced turns"), false);

		await act(async () => render([entry("a"), entry("attempt", { kind: "compaction-attempt" }), entry("b")]));
		assert.equal(row("stats-cost"), formatUsd(3 * one), "real turns and the attempt");
		const items = [...document.querySelectorAll("li")].map((el) => el.textContent);
		assert.equal(items.length, 2, "only the real turns are listed");
		assert.match(items[1]!, /^#2 · /);

		await act(async () => render([entry("attempt", { kind: "compaction-attempt", model: "unknown:model" })]));
		assert.equal(row("stats-cost"), "—", "an unpriced attempt alone shows no dollars");
		assert.equal([...document.querySelectorAll('[data-testid="stats-detail"] span')].some((el) => el.textContent === "Unpriced turns"), false, "and is not an unpriced turn");
	} finally {
		await act(async () => root.unmount()); host.remove(); globalThis.fetch = originalFetch;
	}
});

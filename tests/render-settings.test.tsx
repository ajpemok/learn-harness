/**
 * Settings-surface render tests (thin settings wave): SSR of the section
 * components pins the THIN markup — toggle rows, the graph ladder's
 * graying, the mode control's honest disabled state, the role rows and
 * tool rows. Fetches don't run under renderToStaticMarkup (effects never
 * fire), so the SSR state IS the loading state — asserted as such.
 * Same tsx classic-JSX shim as render-sidebar.test.tsx.
 */
import React from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { renderToStaticMarkup as renderStatic } from "react-dom/server";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { TOGGLE_TOOLS, AgentSection } from "../components/settings/agent-section.tsx";
import { AppearanceSection, GraphSection } from "../components/settings/appearance-section.tsx";
import { AppearanceProvider } from "../components/settings/appearance.tsx";
import { BUILTIN_THEMES, resolveTheme, THEME_COLOR_KEYS, type AppearanceSettings, type Theme } from "../src/core/index.ts";
import { KeysSection } from "../components/settings/keys-section.tsx";
import { KeyboardSection } from "../components/settings/keyboard-section.tsx";
import type { GraphSettings } from "../src/core/index.ts";
import { SettingsDialogBody, SettingsDialogProvider } from "../components/settings/settings-dialog.tsx";
import { KEYBOARD_ACTIONS } from "../src/core/index.ts";
import { DictationLanguageSetting } from "../components/dictation-language.tsx";
import { SettingsMenuTrigger, SettingsRow } from "../components/settings/controls.tsx";
import { SubscriptionConnections } from "../components/settings/subscription-connections.tsx";

function renderToStaticMarkup(node: React.ReactNode) {
	return renderStatic(<InteractionLayersProvider>{node}</InteractionLayersProvider>);
}

/** The full opening tag of the element carrying a testid — attribute
 *  order in React output is not contractual, so assertions run on the
 *  whole tag instead of ordered regex chains. */
function tagOf(html: string, testid: string): string {
	const i = html.indexOf(`data-testid="${testid}"`);
	assert.ok(i >= 0, `missing ${testid}`);
	return html.slice(html.lastIndexOf("<", i), html.indexOf(">", i) + 1);
}

describe("SettingsDialog (the designed surface, SSR)", () => {
	it("provider CLOSED: children only — no dialog, no portal content", () => {
		const html = renderToStaticMarkup(
			<SettingsDialogProvider>
				<p>the app</p>
			</SettingsDialogProvider>,
		);
		assert.ok(html.includes("the app"));
		assert.ok(!html.includes("settings-backdrop"));
		assert.ok(!html.includes("settings-dialog"));
	});

	it("built-in navigation uses the agreed decorative Lucide icons without changing labels or selection", () => {
		const { document } = parseHTML(renderToStaticMarkup(<SettingsDialogBody onClose={() => {}} />));
		const expected = [
			["keys", "Providers", "key"],
			["agent", "Agent", "bot"],
			["appearance", "Appearance", "palette"],
			["graph", "Graph", "waypoints"],
			["keyboard", "Keyboard", "keyboard"],
			["general", "General", "settings"],
			["core-plugins", "Core Plugins", "plug"],
			["plugins", "Community Plugins", "puzzle"],
		];
		assert.ok(document.querySelector('[data-testid="settings-nav"]')!.classList.contains("sm:w-48"), "approved 192px sidebar leaves room for the icon and Community Plugins label");
		assert.ok(document.querySelector('[data-testid="settings-dialog"]')!.classList.contains("w-[920px]"), "overall dialog width is unchanged");
		const buttons = [...document.querySelectorAll('[data-testid="settings-nav"] button')];
		assert.deepEqual(buttons.map(button => button.textContent), expected.map(([, label]) => label));
		for (const [id, label, iconName] of expected) {
			const button = document.querySelector(`[data-testid="settings-nav-${id}"]`)!;
			assert.equal(button.textContent, label);
			assert.equal(button.getAttribute("aria-current"), String(id === "keys"));
			const icons = button.querySelectorAll("svg");
			assert.equal(icons.length, 1);
			const icon = icons[0]!;
			assert.ok(icon.classList.contains(`lucide-${iconName}`), `${id}: agreed icon`);
			assert.ok(icon.classList.contains("size-3.5"));
			assert.ok(icon.classList.contains("shrink-0"));
			assert.equal(icon.getAttribute("aria-hidden"), "true");
			assert.equal(icon.getAttribute("focusable"), "false");
			assert.equal(icon.getAttribute("stroke"), "currentColor", "inherits the themed row color");
			assert.equal(icon.querySelector("title"), null, "icon must not add a second accessible label");
		}
	});

	it("the dialog frame: role=dialog + the ✕ + the six-section nav, Providers first and General last", () => {
		const html = renderToStaticMarkup(<SettingsDialogBody onClose={() => {}} />);
		assert.ok(html.includes('role="dialog"'));
		assert.ok(html.includes('aria-modal="true"'));
		assert.ok(html.includes('aria-label="Close Settings"'));
		for (const id of ["general", "keys", "agent", "appearance", "graph", "keyboard"]) {
			assert.ok(html.includes(`data-testid="settings-nav-${id}"`), id);
		}
		// Providers is the first landing section; internal keys deep links survive.
		assert.ok(tagOf(html, "settings-nav-keys").includes('aria-current="true"'));
		assert.ok(html.indexOf('data-testid="settings-nav-keys"') < html.indexOf('data-testid="settings-nav-general"'));
		assert.ok(tagOf(html, "settings-nav-keyboard").includes('aria-current="false"'));
		// Fetches don't run under SSR — the loading state IS the SSR state.
		assert.ok(html.includes("Loading settings…"));
		// Modal-only doctrine: no link back to /settings anywhere in it.
		assert.ok(!html.includes('href="/settings"'));
	});
});

describe("the shared settings dropdown trigger", () => {
	it("Agent, Appearance and dictation use the same compact dark mono trigger", () => {
		const surfaces = [
			[renderToStaticMarkup(<AgentSection agent={undefined} models={undefined} graph={undefined} onSectionChange={() => true} onModelsChange={() => {}} />), "slot-model-strong"],
			[renderToStaticMarkup(<AppearanceSection appearance={undefined} onSectionChange={() => true} />), "font-trigger"],
			[renderToStaticMarkup(<DictationLanguageSetting />), "dictation-language"],
		] as const;
		for (const [html, id] of surfaces) {
			const tag = tagOf(html, id);
			const classes = tag.match(/class="([^"]+)"/)![1]!.split(" ");
			for (const token of ["h-7", "rounded-sm", "border", "border-border", "bg-background", "px-1.5", "font-ui", "text-xs", "hover:border-muted-foreground/50"]) {
				assert.ok(classes.includes(token), `${id}: ${token}`);
			}
			assert.ok(html.includes("▾"), `${id}: shared dropdown indicator`);
		}
	});

	it("preserves native disabling separately from callers' existing click-gated unavailable state", () => {
		const disabled = tagOf(renderToStaticMarkup(<SettingsMenuTrigger value="English" disabled data-testid="disabled-trigger" />), "disabled-trigger");
		const unavailable = tagOf(renderToStaticMarkup(<SettingsMenuTrigger value="Automatic" unavailable data-testid="unavailable-trigger" />), "unavailable-trigger");
		assert.ok(disabled.includes('disabled=""'));
		assert.ok(!unavailable.includes('disabled=""'));
		assert.ok(unavailable.includes("cursor-not-allowed"));
		assert.ok(!unavailable.includes("hover:border-muted-foreground/50"));
	});
});

describe("Providers settings-label typography", () => {
	it("Language uses the standard sans SettingsRow label without changing its mono trigger", () => {
		const html = renderToStaticMarkup(<DictationLanguageSetting />);
		assert.ok(html.includes('<span class="block font-prose text-(length:--lh-prose-size)">Dictation language</span>'));
		assert.ok(tagOf(html, "dictation-language").includes("font-ui text-xs"));
	});

	it("only Providers subscription labels use sans; setup labels retain their compact mono styling", () => {
		const settings = renderToStaticMarkup(<SubscriptionConnections />);
		const setup = renderToStaticMarkup(<SubscriptionConnections setup />);
		for (const label of ["ChatGPT", "GitHub Copilot", "Grok"]) {
			assert.ok(settings.includes(`<span class="font-prose text-(length:--lh-prose-size) text-foreground">${label}</span>`), `${label}: settings sans label`);
			assert.ok(setup.includes(`<span class="font-ui text-xs text-foreground">${label}</span>`), `${label}: unchanged setup label`);
		}
		assert.equal((settings.match(/>Connect<\/button>/g) ?? []).length, 3);
		assert.equal((setup.match(/>Connect<\/button>/g) ?? []).length, 3);
	});
});

describe("AgentSection (thin SSR)", () => {
	it("reasoning token estimation is an accessible Context toggle, off by default and reflecting saved choices", () => {
		for (const includeReasoning of [undefined, false, true]) {
			const html = renderToStaticMarkup(<AgentSection
				agent={undefined} models={undefined} graph={undefined}
				compaction={includeReasoning === undefined ? undefined : { thresholdTokens: 120_000, includeReasoning }}
				onSectionChange={() => {}} onModelsChange={() => {}} onCompactionChange={() => {}}
			/>);
			const context = html.split('data-testid="group-context"')[1]?.split('data-testid="group-prompts"')[0] ?? "";
			const toggle = tagOf(context, "toggle-include-reasoning-in-token-estimates-openai-responses-only-");
			assert.ok(toggle.includes('role="switch"'));
			assert.ok(toggle.includes(`aria-checked="${includeReasoning === true}"`));
			assert.ok(toggle.includes('aria-label="Include Reasoning in Token Estimates (OpenAI Responses Only)"'));
			assert.ok(context.includes(">Include Reasoning in Token Estimates (OpenAI Responses Only)</span>"));
			assert.ok(context.includes("Off uses the original text-based estimate."));
			assert.ok(context.indexOf('data-testid="compaction-row-threshold"') < context.indexOf('data-testid="compaction-row-reasoning"'),
				"the opt-in sits below the threshold within Context");
		}
	});
	it("the idle cache rows follow the reasoning row in order, with their labels, test ids, hints and disabled states", () => {
		const render = (cacheWarming?: { enabled?: boolean; windowMinutes?: number }, compaction?: { idleCompaction?: boolean; idleThresholdTokens?: number }) => {
			const html = renderToStaticMarkup(<AgentSection
				agent={undefined} models={undefined} graph={undefined} compaction={compaction} cacheWarming={cacheWarming}
				onSectionChange={() => true} onModelsChange={() => {}} onCompactionChange={() => true} onCacheWarmingChange={() => true}
			/>);
			return html.split('data-testid="group-context"')[1]?.split('data-testid="group-prompts"')[0] ?? "";
		};
		const labels = ["Keep Prompt Cache Warm While Idle", "Keep Warm for (Minutes)", "Compact Before Cache Expires", "Idle Compaction Threshold"];
		const controls = ["toggle-cache-warming", "input-cache-warming-window", "toggle-idle-compaction", "input-idle-compaction-threshold"];
		const off = render();
		const positions = ['data-testid="compaction-row-reasoning"', ...controls.map((id) => `data-testid="${id}"`)].map((marker) => off.indexOf(marker));
		assert.ok(positions.every((at) => at >= 0), "every row is in the Context group");
		assert.deepEqual([...positions].sort((a, b) => a - b), positions, "below the reasoning row, in order");
		const labelPositions = labels.map((label) => off.indexOf(`>${label}</span>`));
		assert.ok(labelPositions.every((at) => at >= 0), "every label, exactly as written");
		assert.deepEqual([...labelPositions].sort((a, b) => a - b), labelPositions);
		for (const [i, control] of controls.entries()) assert.ok(off.indexOf(`>${labels[i]}</span>`) < off.indexOf(`data-testid="${control}"`), `${control} sits in its labelled row`);

		// Defaults: both switches off, and each number input disabled with the
		// resolved value as placeholder and hint.
		for (const id of ["toggle-cache-warming", "toggle-idle-compaction"]) assert.ok(tagOf(off, id).includes('aria-checked="false"'), id);
		assert.ok(tagOf(off, "toggle-cache-warming").includes('aria-label="Keep Prompt Cache Warm While Idle"'));
		assert.ok(tagOf(off, "toggle-idle-compaction").includes('aria-label="Compact Before Cache Expires"'));
		const window = tagOf(off, "input-cache-warming-window");
		for (const attribute of ['type="number"', 'placeholder="30"', 'value=""', "disabled"]) assert.ok(window.includes(attribute), attribute);
		const threshold = tagOf(off, "input-idle-compaction-threshold");
		for (const attribute of ['type="number"', 'placeholder="80000"', 'value=""', "disabled"]) assert.ok(threshold.includes(attribute), attribute);
		assert.ok(off.includes(">30 min</span>"));
		assert.ok(off.includes(">80000 tok</span>"));

		// Switched on with saved values: enabled inputs showing them.
		const on = render({ enabled: true, windowMinutes: 45 }, { idleCompaction: true, idleThresholdTokens: 60_000 });
		for (const id of ["toggle-cache-warming", "toggle-idle-compaction"]) assert.ok(tagOf(on, id).includes('aria-checked="true"'), id);
		assert.ok(!tagOf(on, "input-cache-warming-window").includes("disabled"));
		assert.ok(tagOf(on, "input-cache-warming-window").includes('value="45"'));
		assert.ok(!tagOf(on, "input-idle-compaction-threshold").includes("disabled"));
		assert.ok(tagOf(on, "input-idle-compaction-threshold").includes('value="60000"'));
		assert.ok(on.includes(">45 min</span>"));
		assert.ok(on.includes(">60000 tok</span>"));

		// Each input follows its own switch.
		const mixed = render({ enabled: true }, { idleCompaction: false });
		assert.ok(!tagOf(mixed, "input-cache-warming-window").includes("disabled"));
		assert.ok(tagOf(mixed, "input-idle-compaction-threshold").includes("disabled"));
	});
	it("the prefix summary toggle sits below the reasoning row and above the warming toggle, off by default", () => {
		const render = (compaction?: { prefixSummary?: boolean }) => {
			const html = renderToStaticMarkup(<AgentSection
				agent={undefined} models={undefined} graph={undefined} compaction={compaction} cacheWarming={undefined}
				onSectionChange={() => true} onModelsChange={() => {}} onCompactionChange={() => true} onCacheWarmingChange={() => true}
			/>);
			return html.split('data-testid="group-context"')[1]?.split('data-testid="group-prompts"')[0] ?? "";
		};
		const label = "Reuse Prompt Cache for Compaction Summaries";
		const off = render();
		const reasoning = off.indexOf('data-testid="compaction-row-reasoning"');
		const row = off.indexOf(`>${label}</span>`);
		const toggle = off.indexOf('data-testid="toggle-prefix-summary"');
		const warming = off.indexOf(">Keep Prompt Cache Warm While Idle</span>");
		assert.ok(reasoning >= 0 && row > reasoning && toggle > row && warming > toggle, "below the reasoning row, above the warming row");
		assert.ok(tagOf(off, "toggle-prefix-summary").includes('aria-checked="false"'));
		assert.ok(tagOf(off, "toggle-prefix-summary").includes(`aria-label="${label}"`));
		assert.ok(tagOf(render({ prefixSummary: true }), "toggle-prefix-summary").includes('aria-checked="true"'));
	});
	it("each cache switch carries its exact hint under its label", () => {
		const html = renderToStaticMarkup(<AgentSection
			agent={undefined} models={undefined} graph={undefined} compaction={undefined} cacheWarming={undefined}
			onSectionChange={() => true} onModelsChange={() => {}} onCompactionChange={() => true} onCacheWarmingChange={() => true}
		/>);
		const rows: [string, string, string][] = [
			["Reuse Prompt Cache for Compaction Summaries", "Direct Anthropic API only. Sends the summary request after the cached conversation, so most of its input is billed at the cache-read rate. Uses the text summary when the cache cannot be reused.", "toggle-prefix-summary"],
			["Keep Prompt Cache Warm While Idle", "Direct Anthropic API only. Sends a small billed request before the cache expires while a window is open. Sends nothing when the cache lifetime already covers the time below.", "toggle-cache-warming"],
			["Compact Before Cache Expires", "Direct Anthropic API only. Compacts an idle session above the threshold below shortly before its cache expires, so the next turn rewrites a smaller cache.", "toggle-idle-compaction"],
		];
		for (const [label, hint, toggle] of rows) {
			const labelAt = html.indexOf(`>${label}</span>`), hintAt = html.indexOf(`>${hint}</span>`), toggleAt = html.indexOf(`data-testid="${toggle}"`);
			assert.ok(labelAt >= 0 && hintAt > labelAt && toggleAt > hintAt, label);
		}
	});
	it("Models exposes worker concurrency with exact help text and an unset default of 8", () => {
		const render = (agent: { workerRequestConcurrency?: number } | undefined) => renderToStaticMarkup(
			<AgentSection agent={agent} models={undefined} graph={undefined} compaction={undefined} onSectionChange={() => true} onModelsChange={() => {}} onCompactionChange={() => true} />,
		);
		const html = render(undefined);
		assert.ok(html.includes("Concurrent Worker Requests"));
		assert.ok(html.includes("Maximum simultaneous background-worker model requests. Direct conversations are not limited."));
		const input = tagOf(html, "input-worker-request-concurrency");
		for (const attribute of ['type="number"', 'min="1"', 'step="1"', 'placeholder="8"', 'value=""']) assert.ok(input.includes(attribute), attribute);
		assert.ok(!input.includes('max="'), "no arbitrary ceiling");
		assert.ok(html.indexOf('data-testid="worker-request-concurrency-row"') < html.indexOf('data-testid="group-tools"'), "row belongs to Models");
		assert.ok(tagOf(render({ workerRequestConcurrency: 23 }), "input-worker-request-concurrency").includes('value="23"'));
	});

	it("renders the three model SLOT rows (slots-only, fix wave: unpicked reads —, no Default option)", () => {
		const html = renderToStaticMarkup(<AgentSection agent={undefined} models={undefined} graph={undefined} onSectionChange={() => true} onModelsChange={() => {}} />);
		for (const slot of ["strong", "cheap", "vision"]) {
			assert.ok(html.includes(`data-testid="slot-row-${slot}"`), slot);
			// The shared model-picker dropdown as the opened menu (owner,
			// 2026-09-20), the thin trigger as the collapsed look.
			assert.ok(html.includes(`data-testid="slot-model-${slot}"`), `${slot} model trigger`);
			assert.ok(html.includes(`data-testid="slot-thinking-${slot}"`), `${slot} thinking trigger`);
			// the roster hint rides every row
			assert.ok(html.includes("The main model for your sessions") || slot !== "strong", "strong roster");
		}
		// Fix wave: no Default anywhere — an unpicked slot reads "—"
		// (the owner's no-factory-fallback language), and no menu
		// carries a Default row (menu-default testid is retired).
		assert.equal((html.match(/>Default<\/span>/g) ?? []).length, 0, "no Default trigger");
		assert.ok(!html.includes('data-testid="menu-default"'), "no Default row");
		assert.equal((html.match(/>—<\/span>/g) ?? []).length, 6, "three slots × two — triggers");
		// the per-role rows are GONE (slots-only)
		for (const role of ["researcher", "demoBuilder", "visualMaker"]) {
			assert.ok(!html.includes(`data-testid="role-row-${role}"`), `${role} retired`);
		}
		assert.ok(html.includes('data-testid="group-models"'), "Models sub-group");
		assert.ok(html.includes('data-testid="group-tools"'), "Tools sub-group");
		assert.ok(html.includes('data-testid="group-prompts"'), "System prompts sub-group");
	});

	it("the search-engine row renders with its live reason (search wave 2026-09-20)", () => {
		const html = renderToStaticMarkup(<AgentSection agent={undefined} models={undefined} graph={undefined} onSectionChange={() => true} onModelsChange={() => {}} />);
		assert.ok(html.includes('data-testid="search-engine-row"'), "the row");
		assert.ok(html.includes('data-testid="search-engine-trigger"'), "the trigger");
		// SSR: /api/search never fired → no reason line yet, trigger reads Automatic
		assert.ok(html.includes("Automatic"), "unset engine reads Automatic");
		// the explicit preference shows the chosen engine in the trigger
		const html2 = renderToStaticMarkup(
			<AgentSection agent={{ search: { engine: "tavily" } }} models={undefined} graph={undefined} onSectionChange={() => true} onModelsChange={() => {}} />,
		);
		assert.ok(html2.includes("Tavily"), "pinned engine visible in the trigger");
		const exa = renderToStaticMarkup(
			<AgentSection agent={{ search: { engine: "exa" } }} models={undefined} graph={undefined} onSectionChange={() => {}} onModelsChange={() => {}} />,
		);
		assert.ok(exa.includes("Exa"), "an Exa pin retains its label in the trigger");
		const html3 = renderToStaticMarkup(
			<AgentSection agent={{ search: { engine: "firecrawl" } }} models={undefined} graph={undefined} onSectionChange={() => {}} onModelsChange={() => {}} />,
		);
		assert.ok(html3.includes("Firecrawl"), "a Firecrawl pin reads by its label");
		const ollama = renderToStaticMarkup(
			<AgentSection agent={{ search: { engine: "ollama" } }} models={undefined} graph={undefined} onSectionChange={() => {}} onModelsChange={() => {}} />,
		);
		assert.ok(ollama.includes("Ollama"), "an Ollama pin reads by its label");
	});

	it("the prober graph-tools row: FIRST in the Tools group, default ON, its own key (wave 7)", () => {
		// Default state: graph on, graphTools absent → ON, the describing
		// hint rides (the search-row hint discipline).
		const html = renderToStaticMarkup(<AgentSection agent={undefined} models={undefined} graph={undefined} onSectionChange={() => true} onModelsChange={() => {}} />);
		const toolsGroup = html.split('data-testid="group-tools"')[1] ?? "";
		const rows = [...toolsGroup.matchAll(/data-testid="(graph-tools-row|session-tools-row|quiz-mechanics-row|tool-row-\w+)"/g)].map((m) => m[1]);
		assert.equal(rows[0], "graph-tools-row", "graph tools is the FIRST row of the Tools group");
		// (the apostrophe in "sessions'" HTML-escapes — match up to it)
		assert.ok(html.includes("Lets the tutor consult your knowledge map between sessions"), "the describing hint");
		assert.ok((html.split('data-testid="graph-tools-row"')[1] ?? "").includes('aria-checked="true"'), "absent = on");
		const rowHtml = html.split('data-testid="graph-tools-row"')[1]?.split('data-testid="session-tools-row"')[0] ?? "";
		assert.ok(!rowHtml.includes("opacity-40"), "lit while the graph is on (the search row may dim — no keys in SSR)");
	});

	it("graph disabled dims the graph-tools row with the honest hint (the predicate composes)", () => {
		const html = renderToStaticMarkup(
			<AgentSection agent={undefined} models={undefined} graph={{ enabled: false }} onSectionChange={() => true} onModelsChange={() => {}} />,
		);
		const row = html.split('data-testid="graph-tools-row"')[1]?.split('data-testid="session-tools-row"')[0] ?? "";
		assert.ok(row.includes("opacity-40"), "row dims when the graph is off");
		assert.ok(row.includes("Graph is disabled"), "the reason hint replaces the description");
		assert.ok(row.includes("disabled"), "toggle untouchable while the graph is off");
	});

	it("an explicit graphTools off shows stored-off (the record never lies)", () => {
		const html = renderToStaticMarkup(
			<AgentSection agent={{ graphTools: { enabled: false } }} models={undefined} graph={undefined} onSectionChange={() => true} onModelsChange={() => {}} />,
		);
		const row = html.split('data-testid="graph-tools-row"')[1] ?? "";
		assert.ok(row.includes('aria-checked="false"'), "stored-off renders off");
	});

	it("renders the four job-tool rows", () => {
		assert.deepEqual([...TOGGLE_TOOLS], ["research", "demo", "visual", "pdf"]);
		const html = renderToStaticMarkup(<AgentSection agent={undefined} models={undefined} graph={undefined} onSectionChange={() => true} onModelsChange={() => {}} />);
		for (const id of TOGGLE_TOOLS) assert.ok(html.includes(`data-testid="tool-row-${id}"`), id);
	});

	it("tools default ON (absent key = enabled)", () => {
		const html = renderToStaticMarkup(<AgentSection agent={undefined} models={undefined} graph={undefined} onSectionChange={() => true} onModelsChange={() => {}} />);
		for (const id of TOGGLE_TOOLS) {
			assert.ok(tagOf(html, `toggle-tool-${id}`).includes('aria-checked="true"'), `${id} defaults on`);
		}
	});

	it("shows one Session tools switch between Graph tools and Quizzing with the hint and stored state", () => {
		for (const value of [undefined, false]) {
			const { document } = parseHTML(renderToStaticMarkup(<AgentSection agent={value === undefined ? undefined : { tools: { query_sessions: value } }}
				models={undefined} graph={{ enabled: false }} onSectionChange={() => true} onModelsChange={() => {}} />));
			const rows = document.querySelectorAll('[data-testid="group-tools"] [data-testid="session-tools-row"]');
			assert.equal(rows.length, 1);
			const row = rows[0]!;
			assert.equal(row.previousElementSibling?.getAttribute("data-testid"), "graph-tools-row");
			assert.equal(row.nextElementSibling?.getAttribute("data-testid"), "quiz-mechanics-row");
			assert.equal(row.firstElementChild?.firstElementChild?.textContent, "Session tools");
			const switches = row.querySelectorAll('[role="switch"]');
			assert.equal(switches.length, 1);
			assert.equal(switches[0]!.getAttribute("aria-label"), "Session tools");
			assert.equal(switches[0]!.getAttribute("aria-checked"), String(value ?? true));
			assert.equal(switches[0]!.hasAttribute("disabled"), false, "session tools remain available while graph tools are disabled");
			assert.ok(!document.querySelector('[data-testid="tool-row-grep_sessions"]'));
			assert.equal(row.firstElementChild?.lastElementChild?.textContent, "Lets the main session agent search and query saved learning sessions.");
		}
	});

	it("an overridden SLOT shows its model in the trigger, tools carry the delta", () => {
		const html = renderToStaticMarkup(
			<AgentSection
				agent={{ tools: { demo: false } }}
				models={{ strong: { model: { provider: "zai", id: "glm-4.7-flash" } } }}
				onSectionChange={() => true}
				onModelsChange={() => {}}
			/>,
		);
		// The trigger shows the stored id even with no catalog loaded (a
		// trigger reading "Default" over a live override would lie).
		assert.ok(html.includes("glm-4.7-flash"), "the override id is visible (prettyModel form, no auto-caps)");
		assert.ok(tagOf(html, "toggle-tool-demo").includes('aria-checked="false"'), "demo off");
		assert.ok(tagOf(html, "toggle-tool-visual").includes('aria-checked="true"'), "visual still on");
	});

	it("prompts show the loading state under SSR (effects never fire)", () => {
		const html = renderToStaticMarkup(<AgentSection agent={undefined} models={undefined} graph={undefined} onSectionChange={() => true} onModelsChange={() => {}} />);
		assert.ok(html.includes("Loading prompt segments"));
	});
});

describe("GraphSection — master switch + chunk budget (wave 7 + 2026-10-02)", () => {
	// Wave 7 (owner ruling 2026-09-23): the section is the master switch —
	// the embedding/clustering/labeling rungs and the BYOK model picker are
	// gone (clustering is the free birth-session partition, labels ARE
	// session names). The chunk budget (2026-10-02) joined as the second and
	// only other control — it denominates the coverage ring and gates the
	// auto-extraction trigger, resolved through the same core resolver the
	// server uses (the 4096-fallback fix).
	it("renders the master-switch row — EXTRACTION since 2026-10-06 (the data channel, renamed when rendering split off)", () => {
		const html = renderToStaticMarkup(<GraphSection graph={undefined} onSectionChange={() => true} />);
		assert.ok(html.includes('data-testid="graph-row-enabled"'));
		assert.ok(html.includes(">Extraction<"), "the row names the DATA channel, not 'Graph'");
		assert.ok(!html.includes("graph-row-embedding"), "the dead rungs render nothing");
		assert.ok(!html.includes("Embedding model"), "the picker is gone");
		assert.ok(!html.includes("graph-row-clustering"));
		assert.ok(!html.includes("graph-row-labeling"));
		assert.ok(tagOf(html, "toggle-extraction-enabled").includes('aria-checked="true"'), "absent record = factory ON");
	});

	it("a stored off record shows the extraction switch off", () => {
		const html = renderToStaticMarkup(<GraphSection graph={{ enabled: false }} onSectionChange={() => true} />);
		assert.ok(tagOf(html, "toggle-extraction-enabled").includes('aria-checked="false"'));
	});

	it("the GRAPH RENDERING row (2026-10-06): display-only — absent record = factory ON, stored off shows off", () => {
		const html = renderToStaticMarkup(<GraphSection graph={undefined} onSectionChange={() => true} />);
		assert.ok(html.includes('data-testid="graph-row-rendering"'));
		assert.ok(html.includes(">Graph Rendering<"));
		assert.ok(tagOf(html, "toggle-graph-rendering-enabled").includes('aria-checked="true"'), "the home defaults to the canvas");
		const off = renderToStaticMarkup(<GraphSection graph={{ rendering: false }} onSectionChange={() => true} />);
		assert.ok(tagOf(html, "toggle-extraction-enabled").includes('aria-checked="true"'), "rendering off does NOT touch extraction");
		assert.ok(tagOf(off, "toggle-graph-rendering-enabled").includes('aria-checked="false"'));
	});

	it("the chunk-budget row: unset shows EMPTY with the factory placeholder + hint — one truth with the trigger", () => {
		const html = renderToStaticMarkup(<GraphSection graph={undefined} onSectionChange={() => true} />);
		const input = tagOf(html, "input-chunk-tokens");
		assert.ok(input.includes('placeholder="4096"'), "the placeholder IS the resolved factory default");
		assert.ok(!/value="\d/.test(input), "unset renders EMPTY, not a materialized 4096");
		assert.ok(html.includes(">4096 tok</"), "the hint reports the resolved truth");
	});

	it("a stored budget shows its value and denominates the hint", () => {
		const html = renderToStaticMarkup(
			<GraphSection graph={{ enabled: true, extractionChunkTokens: 6000 }} onSectionChange={() => true} />,
		);
		assert.ok(tagOf(html, "input-chunk-tokens").includes('value="6000"'));
		assert.ok(html.includes(">6000 tok</"));
	});
});

describe("KeysSection (thin SSR)", () => {
	it("SSR = the loading state (effects never fire)", () => {
		const html = renderToStaticMarkup(<KeysSection />);
		assert.ok(html.includes("Loading keys…"));
	});
});

/** The section as the app mounts it: under the provider the layout feeds
 *  from the record (the active theme resolved server-side). */
function renderAppearance(appearance: AppearanceSettings | undefined, customs: Theme[] = []): string {
	const theme = resolveTheme(appearance?.theme, customs);
	return renderToStaticMarkup(
		<AppearanceProvider initialAppearance={appearance} initialTheme={theme}>
			<AppearanceSection appearance={appearance} onSectionChange={() => {}} />
		</AppearanceProvider>,
	);
}

describe("AppearanceSection (thin SSR)", () => {
	it("each preview is outlined in its own theme's border, so a theme matching the page still shows", () => {
		const html = renderAppearance({ theme: "rose-pine-dawn" });
		for (const t of BUILTIN_THEMES) {
			const start = html.indexOf(`data-testid="theme-card-${t.id}"`);
			const card = html.slice(start, html.indexOf("</button>", start));
			assert.ok(card.includes(`border-color:${t.colors.border}`), t.id);
		}
	});

	it("the theme grid lists every preset; the stored theme is pressed", () => {
		const html = renderAppearance({ theme: "catppuccin-latte" });
		for (const t of BUILTIN_THEMES) assert.ok(html.includes(`data-testid="theme-card-${t.id}"`), t.id);
		assert.ok(tagOf(html, "theme-card-catppuccin-latte").includes('aria-pressed="true"'));
		for (const t of BUILTIN_THEMES.filter((t) => t.id !== "catppuccin-latte")) {
			assert.ok(tagOf(html, `theme-card-${t.id}`).includes('aria-pressed="false"'), t.id);
		}
		assert.equal((html.match(/lucide-check/g) ?? []).length, 1, "one check, on the selected card");
		assert.match(html, /Catppuccin Latte · light · sets every color below/);
		assert.ok(html.includes('data-testid="theme-import"'));
		assert.ok(html.includes('data-testid="theme-export"'));
		assert.ok(!html.includes("theme-remove-"), "presets cannot be removed");
	});

	it("absent theme = the Default card pressed", () => {
		const html = renderAppearance(undefined);
		assert.ok(tagOf(html, "theme-card-default").includes('aria-pressed="true"'));
	});

	it("an imported theme gets a custom card with a remove button", () => {
		const custom: Theme = { ...BUILTIN_THEMES[0]!, id: "my-ayu", name: "My Ayu", builtin: false };
		const html = renderAppearance({ theme: "my-ayu" }, [custom]);
		assert.ok(tagOf(html, "theme-card-my-ayu").includes('aria-pressed="true"'));
		assert.ok(html.includes('data-testid="theme-remove-my-ayu"'));
		assert.match(html, />custom</);
	});

	it("the Colors block has one override row per theme color, hinting the theme's own hex", () => {
		const mocha = BUILTIN_THEMES.find((t) => t.id === "catppuccin-mocha")!;
		const html = renderAppearance({ theme: "catppuccin-mocha" });
		for (const key of THEME_COLOR_KEYS) assert.ok(html.includes(`data-testid="row-color-${key}"`), key);
		for (const id of ["input-background", "input-bold-color", "input-italic-color", "input-color-warning"]) {
			assert.ok(html.includes(`data-testid="${id}"`), id);
		}
		assert.match(html, new RegExp(`Empty = ${mocha.colors.warning}`));
		assert.ok(tagOf(html, "input-color-surface").includes(`placeholder="${mocha.colors.surface}"`));
		assert.ok(html.includes('data-testid="colors-reset"'));
	});

	it("an override shows in its input and its swatch; the theme stays the hint", () => {
		const html = renderAppearance({ theme: "catppuccin-mocha", background: "#101010", colors: { warning: "#fab387" } });
		assert.ok(tagOf(html, "input-background").includes('value="#101010"'));
		assert.ok(tagOf(html, "input-color-warning").includes('value="#fab387"'));
		assert.ok(tagOf(html, "swatch-warning").includes("#fab387"));
		assert.match(html, /Empty = #1e1e2e/, "the background hint is Mocha's, not the override");
	});

	it("typography keeps its rows; prose size resolves against the factory", () => {
		const html = renderAppearance(undefined);
		assert.ok(html.includes('data-testid="font-trigger"'));
		assert.ok(html.includes('data-testid="row-prose-size"'));
		assert.ok(html.includes('data-testid="row-heading-weight"'));
		assert.ok(html.includes("16px"));
		assert.ok(!html.includes('data-testid="row-mode"'), "the mode row is gone — the theme declares it");
	});
});

describe("KeyboardSection (thin SSR)", () => {
	it("renders every registry action in its scope group", () => {
		const html = renderToStaticMarkup(<KeyboardSection />);
		for (const def of KEYBOARD_ACTIONS) {
			assert.ok(html.includes(`data-testid="kbd-row-${def.id}"`), def.id);
		}
		assert.ok(html.includes("kbd-scope-global"));
		assert.ok(html.includes("kbd-scope-chat"));
	});

	it("server markup carries no browser note", () => {
		const html = renderToStaticMarkup(<KeyboardSection />);
		assert.ok(!html.includes("kbd-browser-note"), "the note renders after mount");
		assert.ok(!html.includes("Your browser keeps"));
	});

	it("open-settings is in the registry with the settings chord", () => {
		const def = KEYBOARD_ACTIONS.find((a) => a.id === "open-settings");
		assert.ok(def, "the action exists");
		assert.equal(def?.scope, "global");
		assert.equal(def?.binding, "mod+,");
	});

	it("displayOnly actions list but never offer Rebind", () => {
		const html = renderToStaticMarkup(<KeyboardSection />);
		assert.ok(html.includes("Fixed — part of this screen"));
		assert.ok(!html.includes(`data-testid="kbd-rebind-question-next-row"`), "surface keys stay put");
		// The model-menu entries are GONE entirely (owner, 2026-10-10):
		// obvious in-field navigation, not settings material.
		assert.ok(!html.includes("Model menu"), "model-menu rows removed");
		assert.ok(!KEYBOARD_ACTIONS.some((a) => a.id as string === "model-menu-walk"));
		assert.ok(!KEYBOARD_ACTIONS.some((a) => a.id as string === "model-menu-pick"));
	});
});

describe("Settings text", () => {
	it("a row hint wraps with balanced lines", () => {
		const html = renderToStaticMarkup(<SettingsRow label="Label" hint="A hint long enough to wrap onto a second line.">x</SettingsRow>);
		assert.match(html, /<span class="block text-balance text-xs text-muted-foreground\/70">A hint long enough/);
	});

	it("Agent row labels and buttons use Title Case", () => {
		const html = renderToStaticMarkup(<AgentSection
			agent={undefined} models={undefined} graph={undefined} compaction={undefined} cacheWarming={undefined}
			onSectionChange={() => true} onModelsChange={() => {}} onCompactionChange={() => true} onCacheWarmingChange={() => true}
		/>);
		for (const text of [">Concurrent Worker Requests</span>", ">File Access</span>", ">Restrict to Listed Folders</span>", ">Add Folder</button>",
			">Include Reasoning in Token Estimates (OpenAI Responses Only)</span>", ">Show Advanced Settings</button>", 'aria-label="Allowed Folder Path"']) assert.ok(html.includes(text), text);
	});
});

describe("Settings at phone width", () => {
	it("below sm the section list is a scrolling row above full-width content; from sm the side list returns", () => {
		const { document } = parseHTML(renderToStaticMarkup(<SettingsDialogBody onClose={() => {}} />));
		const nav = document.querySelector('[data-testid="settings-nav"]')!;
		for (const name of ["flex", "overflow-x-auto", "border-b", "sm:flex-col", "sm:w-48", "sm:overflow-y-auto", "sm:border-r", "sm:border-b-0"]) assert.ok(nav.classList.contains(name), name);
		assert.ok(!nav.classList.contains("flex-col") && !nav.classList.contains("w-48"), "no side column below sm");
		const columns = nav.parentElement!;
		for (const name of ["flex-col", "sm:flex-row"]) assert.ok(columns.classList.contains(name), name);
		const content = document.querySelector('[data-testid="settings-content"]')!;
		for (const name of ["min-h-0", "min-w-0", "flex-1"]) assert.ok(content.classList.contains(name), name);
		const button = document.querySelector('[data-testid="settings-nav-plugins"]')!;
		for (const name of ["whitespace-nowrap", "sm:w-full", "sm:whitespace-normal"]) assert.ok(button.classList.contains(name), name);
	});

	it("a row lets its control drop under its label below sm and keeps one line from sm", () => {
		const { document } = parseHTML(renderToStaticMarkup(<SettingsRow label="Label" testid="row">x</SettingsRow>));
		const row = document.querySelector('[data-testid="row"]')!;
		for (const name of ["flex-wrap", "sm:flex-nowrap", "gap-x-4"]) assert.ok(row.classList.contains(name), name);
		const label = row.firstElementChild!;
		for (const name of ["min-w-0", "flex-[1_1_9rem]", "sm:flex-initial"]) assert.ok(label.classList.contains(name), name);
	});

	it("the colour overrides take one column below sm and two from sm", () => {
		const html = renderAppearance(undefined);
		assert.ok(html.includes('class="grid grid-cols-1 gap-x-10 gap-y-2 sm:grid-cols-2"'));
	});
});

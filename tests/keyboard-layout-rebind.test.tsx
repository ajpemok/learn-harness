import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import type { Root } from "react-dom/client";
import { KeyboardSection } from "../components/settings/keyboard-section.tsx";
import { actionForBinding, eventBinding, formatBinding, loadOverrides } from "../src/core/keyboard.ts";

const { window, document } = parseHTML("<html><body></body></html>");
const storage = new Map<string, string>();
Object.assign(window, { localStorage: {
	getItem: (key: string) => storage.get(key) ?? null,
	setItem: (key: string, value: string) => { storage.set(key, value); },
	removeItem: (key: string) => { storage.delete(key); },
} });
Object.assign(globalThis, { window, document });
const roots: { root: Root; host: HTMLElement }[] = [];

async function mount() {
	const host = document.createElement("div") as unknown as HTMLElement;
	document.body.append(host);
	const { createRoot } = await import("react-dom/client");
	const root = createRoot(host);
	roots.push({ root, host });
	await act(async () => { root.render(<KeyboardSection />); });
	return host;
}

async function click(host: HTMLElement, id: string) {
	const button = host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
	assert.ok(button);
	await act(async () => { button.click(); });
}

async function press(init: { key: string; code: string; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; shiftKey?: boolean }) {
	const event = Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), {
		ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...init,
	});
	await act(async () => { window.dispatchEvent(event); });
	return event;
}

function binding(init: Parameters<typeof press>[0]) {
	return eventBinding({ ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...init } as KeyboardEvent);
}

afterEach(async () => {
	for (const { root, host } of roots.splice(0)) {
		await act(async () => { root.unmount(); });
		host.remove();
	}
	storage.clear();
});

describe("keyboard rebind shares layout normalization with dispatch", () => {
	it("captures a Russian modified key as an ordinary binding and resets it normally", async () => {
		const host = await mount();
		await click(host, "kbd-rebind-find");
		const event = await press({ key: "л", code: "KeyK", ctrlKey: true, shiftKey: true });
		assert.equal(event.defaultPrevented, true, "capture must not type the layout character");
		assert.deepEqual(loadOverrides(), { find: "mod+shift+k" });
		assert.equal(actionForBinding(binding({ key: "K", code: "KeyK", metaKey: true, shiftKey: true })), "find");
		await click(host, "kbd-reset-find");
		assert.deepEqual(loadOverrides(), {});
		assert.equal(actionForBinding("mod+f"), "find");
	});

	it("captures Alt/Option physical fallback and matches another non-ASCII layout", async () => {
		const host = await mount();
		await click(host, "kbd-rebind-open-model-picker");
		await press({ key: "˚", code: "KeyK", altKey: true });
		assert.deepEqual(loadOverrides(), { "open-model-picker": "alt+k" });
		assert.equal(actionForBinding(binding({ key: "л", code: "KeyK", altKey: true })), "open-model-picker");
		assert.equal(actionForBinding(binding({ key: "k", code: "KeyK", altKey: true })), "open-model-picker");
	});

	it("still ignores modifier-only keydowns, cancels with Escape, and preserves bare rebinds", async () => {
		const host = await mount();
		await click(host, "kbd-rebind-find");
		await press({ key: "Control", code: "ControlLeft", ctrlKey: true });
		assert.deepEqual(loadOverrides(), {});
		assert.ok(host.textContent!.includes("Press keys…"));
		await press({ key: "Escape", code: "Escape" });
		assert.deepEqual(loadOverrides(), {});
		assert.ok(!host.textContent!.includes("Press keys…"));
		await click(host, "kbd-rebind-find");
		await press({ key: "л", code: "KeyK" });
		assert.deepEqual(loadOverrides(), { find: "л" });
	});

	for (const [id, label, defaultBinding] of [
		["toggle-right-panel", "Toggle Right Panel", "mod+shift+b"],
		["close-right-panel-tab", "Close Right Panel Tab", "alt+w"],
	] as const) it(`${label} rebinds and resets like other core actions`, async () => {
		const host = await mount();
		const row = host.querySelector(`[data-testid="kbd-row-${id}"]`)!;
		assert.ok(row.textContent?.includes(label));
		assert.equal(row.querySelector("kbd")?.textContent, formatBinding(defaultBinding));
		await click(host, `kbd-rebind-${id}`);
		await press({ key: "u", code: "KeyU", ctrlKey: true, altKey: true });
		assert.deepEqual(loadOverrides(), { [id]: "mod+alt+u" });
		assert.equal(actionForBinding("mod+alt+u"), id);
		assert.equal(actionForBinding(defaultBinding), undefined);
		assert.equal(row.querySelector("kbd")?.textContent, formatBinding("mod+alt+u"));
		await click(host, `kbd-reset-${id}`);
		assert.deepEqual(loadOverrides(), {});
		assert.equal(actionForBinding(defaultBinding), id);
	});

	it("an unbound core action reads Unbound, takes a binding on Rebind, and Reset unbinds it again", async () => {
		const host = await mount();
		const shown = () => host.querySelector('[data-testid="kbd-row-toggle-agent-thinking"] kbd')?.textContent;
		assert.equal(shown(), "Unbound");
		await click(host, "kbd-rebind-toggle-agent-thinking");
		await press({ key: "u", code: "KeyU", ctrlKey: true, altKey: true });
		assert.deepEqual(loadOverrides(), { "toggle-agent-thinking": "mod+alt+u" });
		assert.equal(actionForBinding("mod+alt+u"), "toggle-agent-thinking");
		assert.equal(shown(), formatBinding("mod+alt+u"));
		await click(host, "kbd-reset-toggle-agent-thinking");
		assert.equal(shown(), "Unbound");
		assert.equal(actionForBinding("mod+alt+u"), undefined);
	});
});

describe("browser defaults in Settings > Keyboard", () => {
	it("a browser row shows the browser default, and a saved override still wins", async () => {
		const host = await mount();
		const row = () => host.querySelector(`[data-testid="kbd-row-toggle-user-thinking"] kbd`)!.textContent;
		assert.equal(row(), formatBinding("alt+t"));
		assert.equal(host.querySelector(`[data-testid="kbd-row-new-session"] kbd`)!.textContent, formatBinding("mod+shift+o"));
		await click(host, "kbd-rebind-toggle-user-thinking");
		await press({ key: "e", code: "KeyE", ctrlKey: true, shiftKey: true });
		assert.deepEqual(loadOverrides(), { "toggle-user-thinking": "mod+shift+e" });
		assert.equal(row(), formatBinding("mod+shift+e"));
		assert.equal(actionForBinding("mod+shift+e"), "toggle-user-thinking");
		assert.equal(actionForBinding("alt+t"), undefined);
	});
});

describe("core rebinds refuse a key another action uses", () => {
	const alert = (host: HTMLElement) => host.querySelector("[role=alert]")?.textContent ?? null;
	const armed = (host: HTMLElement, id: string) => host.querySelector(`[data-testid="kbd-row-${id}"]`)!.textContent!.includes("Press keys…");

	it("refuses another core action's default, names it and stays armed", async () => {
		const host = await mount();
		await click(host, "kbd-rebind-find");
		const event = await press({ key: "k", code: "KeyK", ctrlKey: true });
		assert.equal(event.defaultPrevented, true);
		assert.equal(alert(host), "Already used by Model Selector.");
		await press({ key: "y", code: "KeyY", altKey: true });
		assert.equal(alert(host), "Already used by Toggle all Why.");
		assert.deepEqual(loadOverrides(), {});
		assert.ok(armed(host, "find"));
		await press({ key: "u", code: "KeyU", ctrlKey: true });
		assert.equal(alert(host), null);
		assert.deepEqual(loadOverrides(), { find: "mod+u" });
	});

	it("refuses the editing chords and stays armed", async () => {
		const host = await mount();
		await click(host, "kbd-rebind-find");
		for (const init of [
			{ key: "c", code: "KeyC", ctrlKey: true },
			{ key: "v", code: "KeyV", metaKey: true },
			{ key: "x", code: "KeyX", ctrlKey: true },
			{ key: "a", code: "KeyA", ctrlKey: true },
			{ key: "z", code: "KeyZ", ctrlKey: true },
			{ key: "Z", code: "KeyZ", metaKey: true, shiftKey: true },
			{ key: "y", code: "KeyY", ctrlKey: true },
		]) {
			await press(init);
			assert.equal(alert(host), "Reserved for text editing.", init.code);
			assert.ok(armed(host, "find"));
		}
		assert.deepEqual(loadOverrides(), {});
	});

	it("names the action the dispatcher fires for the key: a saved override owns it, not the shadowed default", async () => {
		storage.set("lh:keymap", JSON.stringify({ find: "mod+k" }));
		const host = await mount();
		// Find already answers to Mod+K, so recording it again on Find is not a clash.
		await click(host, "kbd-rebind-find");
		await press({ key: "k", code: "KeyK", ctrlKey: true });
		assert.equal(alert(host), null);
		assert.ok(!armed(host, "find"));
		// Model Selector's default is the same key, and Find holds it.
		await click(host, "kbd-rebind-open-model-picker");
		await press({ key: "k", code: "KeyK", ctrlKey: true });
		assert.equal(alert(host), "Already used by Find.");
		assert.deepEqual(loadOverrides(), { find: "mod+k" });
	});

	it("checks the browser default and saved overrides, not only the desktop defaults", async () => {
		storage.set("lh:keymap", JSON.stringify({ "open-model-picker": "mod+shift+y" }));
		const host = await mount();
		await click(host, "kbd-rebind-find");
		await press({ key: "†", code: "KeyT", altKey: true });
		assert.equal(alert(host), "Already used by Toggle All Your Thinking.");
		await press({ key: "Y", code: "KeyY", ctrlKey: true, shiftKey: true });
		assert.equal(alert(host), "Already used by Model Selector.");
		await press({ key: "k", code: "KeyK", ctrlKey: true });
		assert.equal(alert(host), null, "a freed default is available");
		assert.deepEqual(loadOverrides(), { "open-model-picker": "mod+shift+y", find: "mod+k" });
	});

	it("pressing the action's own current key is not a clash", async () => {
		const host = await mount();
		await click(host, "kbd-rebind-find");
		await press({ key: "f", code: "KeyF", metaKey: true });
		assert.equal(alert(host), null);
		assert.ok(!armed(host, "find"));
		assert.deepEqual(loadOverrides(), { find: "mod+f" });
	});

	it("leaves saved overrides that already clash as they are", async () => {
		storage.set("lh:keymap", JSON.stringify({ find: "mod+k" }));
		const host = await mount();
		assert.equal(alert(host), null);
		assert.deepEqual(loadOverrides(), { find: "mod+k" });
		assert.equal(host.querySelector(`[data-testid="kbd-row-find"] kbd`)!.textContent, formatBinding("mod+k"));
	});
});

describe("the browser note in Settings > Keyboard", () => {
	const note = (host: HTMLElement) => host.querySelector(`[data-testid="kbd-browser-note"]`)?.textContent ?? null;

	it("a browser names the three chords it keeps, in this platform's format", async () => {
		const host = await mount();
		assert.equal(note(host), `Your browser keeps ${formatBinding("mod+n")}, ${formatBinding("mod+t")} and ${formatBinding("mod+w")}. They never reach this page.`);
	});

	it("the desktop app shows no note", async () => {
		Object.assign(window, { lh: {} });
		try {
			const host = await mount();
			assert.equal(note(host), null);
			assert.equal(actionForBinding("mod+w"), "close-right-panel-tab");
			assert.equal(actionForBinding("alt+w"), undefined);
		} finally { Reflect.deleteProperty(window, "lh"); }
	});
});

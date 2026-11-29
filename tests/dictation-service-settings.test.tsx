import React, { act } from "react";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { parseHTML } from "linkedom";
import { notifySettingsSaved } from "../components/settings-signal.ts";
import { AUTH_KEYS, type AuthKeyStatus, type DictationDefaults, type UserSettings } from "../src/core/index.ts";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { mergeDictationSettings, parseDictationSettingsBody } from "../src/server/settings-body.ts";

let dispose: (() => Promise<void>) | undefined;
let restore: (() => void) | undefined;
const byTest = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`);
const click = async (element: HTMLElement | null) => { assert(element); await act(async () => { element.click(); }); };
async function commit(element: HTMLInputElement, value: string) {
	await act(async () => {
		Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(element, value);
		element.dispatchEvent(new window.Event("input", { bubbles: true }));
	});
	await act(async () => { element.dispatchEvent(new window.Event("focusout", { bubbles: true })); });
}

async function fixture(dictation: UserSettings["dictation"], defaults: DictationDefaults, initialRow?: string) {
	const { window: win, document: doc } = parseHTML("<html><body><div id='root'></div></body></html>");
	let active: Element = doc.body;
	Object.defineProperty(doc, "activeElement", { get: () => active });
	Object.assign(doc, { oninput: null });
	Object.assign(win, { innerWidth: 1280, innerHeight: 900 });
	win.HTMLElement.prototype.focus = function () { active = this; };
	win.HTMLElement.prototype.scrollIntoView = () => {};
	win.HTMLElement.prototype.getBoundingClientRect = () => ({ top: 200, bottom: 230, left: 400, right: 500, width: 100, height: 30, x: 400, y: 200, toJSON() {} });
	const deepgram: AuthKeyStatus = {
		id: "DEEPGRAM_API_KEY", info: AUTH_KEYS.find((key) => key.id === "DEEPGRAM_API_KEY")!,
		present: false, masked: null, source: "none", shadowedByEnv: false,
	};
	const state = {
		record: { version: 1, dictation } as UserSettings,
		writes: [] as unknown[],
		/** Holds the next PUT's reply until it settles. */
		hold: undefined as Promise<void> | undefined,
	};
	const previous = new Map<string, PropertyDescriptor | undefined>();
	for (const [name, value] of Object.entries({
		React, window: win, document: doc, Element: win.Element, HTMLElement: win.HTMLElement,
		HTMLInputElement: win.HTMLInputElement, HTMLTextAreaElement: win.HTMLTextAreaElement,
		Event: win.Event, CustomEvent: win.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true,
		ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
		requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0),
		cancelAnimationFrame: clearTimeout,
		fetch: async (url: string, init?: RequestInit) => {
			if (url === "/api/keys") return Response.json({ keys: [deepgram], providers: [] });
			if (url === "/api/settings") return Response.json({ settings: state.record, dictationDefaults: defaults });
			if (url !== "/api/settings/dictation") return Response.json({}, { status: 404 });
			const body = JSON.parse(init!.body as string);
			state.writes.push(body);
			const hold = state.hold;
			state.hold = undefined;
			await hold;
			// The route: validate, then merge by field.
			const parsed = parseDictationSettingsBody(body);
			if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 });
			state.record = { ...state.record, dictation: mergeDictationSettings(state.record.dictation, parsed.settings) };
			return Response.json({ settings: state.record });
		},
	})) {
		previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
	}
	restore = () => {
		for (const [name, descriptor] of previous) {
			if (descriptor) Object.defineProperty(globalThis, name, descriptor);
			else delete (globalThis as Record<string, unknown>)[name];
		}
	};
	const { createRoot } = await import("react-dom/client");
	const { KeysSection } = await import("../components/settings/keys-section.tsx");
	const root = createRoot(doc.getElementById("root")!);
	await act(async () => { root.render(<InteractionLayersProvider><KeysSection initialRow={initialRow} /></InteractionLayersProvider>); });
	// Each fixture is a distinct server record.
	await act(async () => { notifySettingsSaved("dictation"); });
	dispose = async () => { await act(async () => { root.unmount(); }); };
	return { state, active: () => active };
}

afterEach(async () => { await dispose?.(); restore?.(); dispose = undefined; restore = undefined; });

const ENV: DictationDefaults = { service: "local", url: "http://192.168.1.10:8000/v1", model: "large-v3" };

test("the Dictation group shows the service menu, address and model with the environment as placeholders", async () => {
	await fixture({ language: "pl" }, ENV);
	const group = byTest("group-dictation")!;
	const order = [...group.querySelectorAll("[data-testid]")].map((el) => el.getAttribute("data-testid"))
		.filter((id) => ["row-dictation-service", "key-deepgram_api_key", "row-dictation-url", "row-dictation-model", "row-dictation-language", "dictation-setup-hint"].includes(id!));
	assert.deepEqual(order, ["row-dictation-service", "key-deepgram_api_key", "row-dictation-url", "row-dictation-model", "row-dictation-language", "dictation-setup-hint"]);
	assert.match(byTest("row-dictation-service")!.textContent!, /Dictation Service/);
	assert.match(byTest("dictation-service")!.textContent!, /Local Server/, "the environment address makes Local Server the default");
	assert.match(byTest("row-dictation-url")!.textContent!, /Server Address/);
	assert.match(byTest("row-dictation-url")!.textContent!, /Base address of an OpenAI-compatible transcription server\./);
	assert.equal(byTest<HTMLInputElement>("dictation-url")!.placeholder, ENV.url);
	assert.equal(byTest<HTMLInputElement>("dictation-url")!.value, "");
	assert.equal(byTest<HTMLInputElement>("dictation-model")!.placeholder, "large-v3");
	assert.match(byTest("key-deepgram_api_key")!.className, /opacity-40/, "the Deepgram key does not apply to Local Server");
	assert.match(byTest("dictation-setup-hint")!.className, /opacity-40/);
	assert.doesNotMatch(byTest("row-dictation-url")!.className, /opacity-40/);
	assert.doesNotMatch(byTest("row-dictation-model")!.className, /opacity-40/);
});

test("choosing Deepgram sends only the service and dims the server rows", async () => {
	const f = await fixture({ language: "pl", url: "http://site:9000", model: "site-model" }, ENV);
	assert.equal(byTest<HTMLInputElement>("dictation-url")!.value, "http://site:9000");
	await click(byTest("dictation-service"));
	assert.ok(byTest("dictation-service-menu"));
	assert.deepEqual([...byTest("dictation-service-menu")!.querySelectorAll("button")].map((b) => b.textContent), ["Deepgram", "Local Server✓"]);
	await click(byTest("dictation-service-deepgram"));
	assert.deepEqual(f.state.writes, [{ service: "deepgram" }]);
	assert.deepEqual(f.state.record.dictation, { language: "pl", url: "http://site:9000", model: "site-model", service: "deepgram" });
	assert.equal(byTest("dictation-service-menu"), null);
	assert.match(byTest("dictation-service")!.textContent!, /Deepgram/);
	assert.match(byTest("row-dictation-url")!.className, /opacity-40/);
	assert.match(byTest("row-dictation-model")!.className, /opacity-40/);
	assert.doesNotMatch(byTest("key-deepgram_api_key")!.className, /opacity-40/);
});

test("the address and model send only their own field, clear to the environment, and show a rejection", async () => {
	const f = await fixture({ language: "fr", service: "local" }, { service: "deepgram", url: "", model: "whisper-1" });
	assert.equal(byTest<HTMLInputElement>("dictation-url")!.getAttribute("placeholder"), null, "no environment address, no placeholder");
	assert.equal(byTest<HTMLInputElement>("dictation-model")!.placeholder, "whisper-1");
	await commit(byTest<HTMLInputElement>("dictation-url")!, " http://site:9000/v1/ ");
	await commit(byTest<HTMLInputElement>("dictation-model")!, "small");
	assert.deepEqual(f.state.writes, [{ url: "http://site:9000/v1/" }, { model: "small" }]);
	assert.deepEqual(f.state.record.dictation, { language: "fr", service: "local", url: "http://site:9000/v1", model: "small" });
	assert.equal(byTest<HTMLInputElement>("dictation-url")!.value, "http://site:9000/v1", "the field shows the stored, normalised address");
	await commit(byTest<HTMLInputElement>("dictation-url")!, "");
	assert.deepEqual(f.state.writes.at(-1), { url: null }, "an empty field clears the override");
	await commit(byTest<HTMLInputElement>("dictation-url")!, "ftp://host");
	assert.equal(byTest("dictation-settings-error")!.textContent, "Server address must be an http or https URL");
	assert.equal(byTest<HTMLInputElement>("dictation-url")!.value, "ftp://host", "a rejected address keeps the draft");
	assert.deepEqual(f.state.record.dictation, { language: "fr", service: "local", model: "small" });
});

test("a commit made while another field is still saving applies after it", async () => {
	const f = await fixture({ language: "fr", service: "local" }, ENV);
	let release!: () => void;
	f.state.hold = new Promise<void>((done) => { release = done; });
	await commit(byTest<HTMLInputElement>("dictation-url")!, "http://site:9000/v1");
	await commit(byTest<HTMLInputElement>("dictation-model")!, "small");
	assert.deepEqual(f.state.writes, [{ url: "http://site:9000/v1" }], "the second write waits for the first");
	await act(async () => { release(); });
	assert.deepEqual(f.state.writes, [{ url: "http://site:9000/v1" }, { model: "small" }]);
	assert.deepEqual(f.state.record.dictation, { language: "fr", service: "local", url: "http://site:9000/v1", model: "small" });
	assert.equal(byTest<HTMLInputElement>("dictation-model")!.value, "small");
	assert.equal(byTest("dictation-settings-error"), null);
});

test("the no-address deep link focuses the Server Address field without unfolding a key row", async () => {
	const f = await fixture({ service: "local" }, { service: "deepgram", url: "", model: "whisper-1" }, "LH_STT_URL");
	assert.equal(f.active(), byTest("dictation-url"));
	assert.equal(byTest("key-deepgram_api_key-editor"), null);
});

/**
 * Tests for the settings STORE (settings-storage wave, 2026-09-19):
 * src/store/settings.ts — the record's fs adapter. Uses a fresh isolated
 * HOME/data/auth before importing any store or config; never touches the
 * repo's data or shares a recovery/store directory with another process.
 *
 * (The legacy default-settings.json fold and the chat-section facade died
 * with per-session models, owner 2026-09-28 — sessions own their model
 * from birth, stamped from the strong slot server-side.)
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { after, afterEach, describe, it } from "node:test";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lh-settings-store-"));
process.env.HOME = path.join(directory, "home");
process.env.LH_DATA_DIR = path.join(directory, "data");
process.env.LH_AUTH_FILE = path.join(directory, "auth.json");
fs.mkdirSync(process.env.HOME, { recursive: true });
fs.mkdirSync(process.env.LH_DATA_DIR, { recursive: true });
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");
const { SETTINGS_FILE } = await import("../config.ts");
const { readSettings, writeSettings } = await import("../src/store/settings.ts");
const { resolveSettings } = await import("../src/core/settings-resolution.ts");
const { parseCompactionSettingsBody, parseAppearanceSettingsBody } = await import("../src/server/settings-body.ts");
const { PUT } = await import("../app/api/settings/[section]/route.ts");

after(() => fs.rmSync(directory, { recursive: true, force: true }));

afterEach(() => {
	fs.rmSync(SETTINGS_FILE, { force: true });
});

describe("the settings store", () => {
	it("shares the Antigravity switch and model slots and refuses secondary changes", async (t) => {
		const original = process.env;
		process.env = { ...original, LH_PROVIDER_ROLE: "primary", LH_PROVIDER_SOCKET: "fixture", LH_PROVIDER_ADMIN_SOCKET: "admin" };
		t.after(() => { process.env = original; });
		const put = (section: string, body: object) => PUT(new Request("http://localhost/api/settings/" + section, {
			method: "PUT", body: JSON.stringify(body),
		}), { params: Promise.resolve({ section }) });
		const models = { strong: { model: { provider: "antigravity", id: "fixture" } } };
		writeSettings({ version: 1, models });
		assert.equal((await put("antigravity", { enabled: true })).status, 200);
		process.env.LH_PROVIDER_ROLE = "secondary";
		delete process.env.LH_PROVIDER_ADMIN_SOCKET;
		fs.rmSync(SETTINGS_FILE);
		assert.equal(readSettings()?.antigravity?.enabled, true);
		assert.deepEqual(readSettings()?.models, models);
		assert.equal((await put("antigravity", { enabled: false })).status, 403);
		assert.equal((await put("models", {})).status, 403);
		assert.equal(writeSettings({ version: 1, antigravity: { enabled: false } }).antigravity?.enabled, true);
		assert.deepEqual(JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8")), { version: 1 });
		assert.deepEqual(readSettings()?.models, models);
	});

	it("idle cache settings default off, with a 30 minute window and an 80,000 token idle threshold", () => {
		const resolved = resolveSettings(null);
		assert.deepEqual(resolved.cacheWarming, { enabled: false, windowMinutes: 30 });
		assert.equal(resolved.compaction.idleCompaction, false);
		assert.equal(resolved.compaction.idleThresholdTokens, 80_000);
		writeSettings({ version: 1, compaction: { thresholdTokens: 120_000 } });
		const older = resolveSettings(readSettings());
		assert.deepEqual(older.cacheWarming, { enabled: false, windowMinutes: 30 }, "a record without the section resolves to the defaults");
		assert.equal(older.compaction.idleCompaction, false);
		assert.equal(older.compaction.idleThresholdTokens, 80_000);
	});

	it("prefixSummary defaults off, is kept as a boolean and dropped otherwise, and its PUT stores it", async () => {
		assert.equal(resolveSettings(null).compaction.prefixSummary, false);
		for (const [compaction, stored] of [[{ prefixSummary: true }, { prefixSummary: true }], [{ prefixSummary: false }, { prefixSummary: false }], [{ prefixSummary: "yes" }, {}]] as const) {
			fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ version: 1, compaction }));
			assert.deepEqual(readSettings()?.compaction, stored, JSON.stringify(compaction));
		}
		assert.equal(resolveSettings(readSettings()).compaction.prefixSummary, false, "an invalid value resolves to the default");
		const response = await PUT(new Request("http://localhost/api/settings/compaction", { method: "PUT", body: JSON.stringify({ prefixSummary: true }) }), { params: Promise.resolve({ section: "compaction" }) });
		assert.equal(response.status, 200, await response.clone().text());
		assert.deepEqual(readSettings()?.compaction, { prefixSummary: true });
		assert.equal(resolveSettings(readSettings()).compaction.prefixSummary, true);
	});

	it("the sanitizer clamps and rounds the window, floors the idle threshold and drops invalid values", () => {
		const cases: Array<[unknown, unknown]> = [
			[{ enabled: true, windowMinutes: 44.6 }, { enabled: true, windowMinutes: 45 }],
			[{ windowMinutes: 1 }, { windowMinutes: 5 }],
			[{ windowMinutes: 500 }, { windowMinutes: 120 }],
			[{ enabled: "true", windowMinutes: "30" }, {}],
			[{ windowMinutes: null }, {}],
		];
		for (const [cacheWarming, stored] of cases) {
			fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ version: 1, cacheWarming }));
			assert.deepEqual(readSettings()?.cacheWarming, stored, JSON.stringify(cacheWarming));
		}
		fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ version: 1, cacheWarming: "on" }));
		assert.equal(readSettings()?.cacheWarming, "on", "a non-object section rides along as an unknown value");
		assert.deepEqual(resolveSettings(readSettings()).cacheWarming, { enabled: false, windowMinutes: 30 });
		for (const [compaction, stored] of [
			[{ idleCompaction: true, idleThresholdTokens: 90_000.9 }, { idleCompaction: true, idleThresholdTokens: 90_000 }],
			[{ idleThresholdTokens: 1_000 }, { idleThresholdTokens: 32_000 }],
			[{ idleCompaction: "yes", idleThresholdTokens: -5 }, {}],
		] as const) {
			fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ version: 1, compaction }));
			assert.deepEqual(readSettings()?.compaction, stored, JSON.stringify(compaction));
		}
	});

	it("each section's PUT stores the idle cache settings and leaves the other section alone", async () => {
		const put = (section: string, body: unknown) => PUT(new Request(`http://localhost/api/settings/${section}`, { method: "PUT", body: JSON.stringify(body) }), { params: Promise.resolve({ section }) });
		let response = await put("cacheWarming", { enabled: true, windowMinutes: 15 });
		assert.equal(response.status, 200, await response.clone().text());
		response = await put("compaction", { thresholdTokens: 120_000, idleCompaction: true, idleThresholdTokens: 60_000 });
		assert.equal(response.status, 200, await response.clone().text());
		assert.deepEqual(readSettings()?.cacheWarming, { enabled: true, windowMinutes: 15 });
		assert.deepEqual(readSettings()?.compaction, { thresholdTokens: 120_000, idleCompaction: true, idleThresholdTokens: 60_000 });
		const resolved = resolveSettings(readSettings());
		assert.deepEqual(resolved.cacheWarming, { enabled: true, windowMinutes: 15 });
		assert.equal(resolved.compaction.idleThresholdTokens, 60_000);
		response = await put("cacheWarming", { windowMinutes: 200 });
		assert.equal(response.status, 400);
		assert.match((await response.json()).error, /between 5 and 120/);
		assert.deepEqual(readSettings()?.cacheWarming, { enabled: true, windowMinutes: 15 }, "a rejected PUT changes nothing");
		response = await put("cacheWarming", {});
		assert.equal(response.status, 200);
		assert.deepEqual(readSettings()?.cacheWarming, {}, "replace-whole: absent fields return to the defaults");
		assert.deepEqual(readSettings()?.compaction, { thresholdTokens: 120_000, idleCompaction: true, idleThresholdTokens: 60_000 });
	});

	it("persists worker concurrency, drops invalid disk values, and resets to 8 when unset", () => {
		writeSettings({ version: 1, agent: { workerRequestConcurrency: 29, tools: { research: false } } });
		assert.deepEqual(readSettings()?.agent, { workerRequestConcurrency: 29, tools: { research: false } });
		assert.equal(JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf-8")).agent.workerRequestConcurrency, 29);
		fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ version: 1, agent: { workerRequestConcurrency: 1.5, tools: { research: false } } }));
		assert.deepEqual(readSettings()?.agent, { tools: { research: false } });
		assert.equal(resolveSettings(readSettings()).agent.workerRequestConcurrency, 8);
		writeSettings({ version: 1, agent: { tools: { research: false } } });
		assert.equal("workerRequestConcurrency" in JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf-8")).agent, false);
		assert.equal(resolveSettings(readSettings()).agent.workerRequestConcurrency, 8);
	});

	it("code ligatures persist in either state; omitted and invalid existing settings resolve OFF", () => {
		assert.equal(resolveSettings(readSettings()).appearance.codeLigatures, false);
		for (const codeLigatures of [true, false]) {
			const parsed = parseAppearanceSettingsBody({ codeLigatures, proseFontSize: 20 });
			assert.ok(parsed.ok);
			writeSettings({ version: 1, appearance: parsed.settings });
			assert.deepEqual(readSettings()?.appearance, { codeLigatures, proseFontSize: 20 });
			assert.equal(JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8")).appearance.codeLigatures, codeLigatures);
			assert.equal(resolveSettings(readSettings()).appearance.codeLigatures, codeLigatures);
		}
		for (const appearance of [{ proseFontSize: 20 }, { proseFontSize: 20, codeLigatures: "true" }]) {
			fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ version: 1, appearance }));
			assert.deepEqual(readSettings()?.appearance, { proseFontSize: 20 });
			assert.equal(resolveSettings(readSettings()).appearance.codeLigatures, false);
		}
	});

	it("compact session list is off by default and persists either checkbox state", () => {
		assert.equal(resolveSettings(readSettings()).appearance.compactSessionList, false);
		for (const compactSessionList of [true, false]) {
			const appearance = { compactSessionList, fontFamily: "Georgia" };
			const parsed = parseAppearanceSettingsBody(appearance);
			assert.ok(parsed.ok);
			writeSettings({ version: 1, appearance: parsed.settings });
			assert.deepEqual(readSettings()?.appearance, appearance);
			assert.equal(resolveSettings(readSettings()).appearance.compactSessionList, compactSessionList);
		}
		assert.equal(parseAppearanceSettingsBody({ compactSessionList: "true" }).ok, false);
		fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ version: 1, appearance: { compactSessionList: "true" } }));
		assert.equal(resolveSettings(readSettings()).appearance.compactSessionList, false);
	});

	it("reads null on first boot (no record)", () => {
		fs.rmSync(SETTINGS_FILE, { force: true });
		assert.equal(readSettings(), null);
	});

	it("write→read round-trips through the sanitizer", () => {
		writeSettings({ version: 1, graph: { enabled: false } });
		const out = readSettings();
		assert.ok(out);
		assert.deepEqual(out.graph, { enabled: false });
	});

	it("reasoning estimation defaults off and explicit choices survive parsing, storage, and resolution", () => {
		assert.equal(resolveSettings(null).compaction.includeReasoning, false);
		writeSettings({ version: 1, compaction: { thresholdTokens: 120_000 } });
		assert.equal(resolveSettings(readSettings()).compaction.includeReasoning, false, "older records stay on the original estimator");
		for (const includeReasoning of [true, false]) {
			const parsed = parseCompactionSettingsBody({ thresholdTokens: 120_000, includeReasoning });
			assert.ok(parsed.ok);
			writeSettings({ version: 1, compaction: parsed.settings });
			assert.deepEqual(readSettings()?.compaction, { thresholdTokens: 120_000, includeReasoning });
			assert.equal(resolveSettings(readSettings()).compaction.includeReasoning, includeReasoning);
		}
		writeSettings({ version: 1, compaction: { thresholdTokens: 120_000, includeReasoning: "true" } });
		assert.deepEqual(readSettings()?.compaction, { thresholdTokens: 120_000 }, "invalid disk values are dropped");
		assert.equal(resolveSettings(readSettings()).compaction.includeReasoning, false);
	});

	it("a chat section on disk is IGNORED — the field died with per-session models (owner, 2026-09-28)", () => {
		fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
		// A fossil `chat` section (the old default-settings record) must not
		// resurrect through the sanitizer — the key is simply gone.
		fs.writeFileSync(
			SETTINGS_FILE,
			JSON.stringify({
				version: 1,
				chat: { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" }, thinkingLevel: "low" },
				graph: { enabled: true },
			}),
			"utf-8",
		);
		const out = readSettings();
		assert.ok(out);
		assert.equal("chat" in out, false, "the chat section never surfaces");
		assert.deepEqual(out.graph, { enabled: true }); // siblings survive
	});

	it("corrupt settings.json → null (first-boot semantics), never throws", () => {
		fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
		fs.writeFileSync(SETTINGS_FILE, "{not json", "utf-8");
		assert.equal(readSettings(), null);
	});
});

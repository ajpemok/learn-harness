import assert from "node:assert/strict";
import { test } from "node:test";
import { createDictationLanguageStore } from "../components/dictation-preference.ts";
import type { DictationSettings } from "../src/core/index.ts";
import { mergeDictationSettings, parseDictationSettingsBody } from "../src/server/settings-body.ts";

test("all readers immediately receive the confirmed write without another GET", async () => {
	let reads = 0;
	let notifications = 0;
	let failReads = false;
	const store = createDictationLanguageStore(async (_url, init) => {
		if (init?.method === "PUT") return Response.json({ settings: { version: 1, dictation: JSON.parse(init.body as string) } });
		reads++;
		return failReads ? Response.json({}, { status: 500 }) : Response.json({ settings: null });
	}, () => { notifications++; });
	assert.equal(await store.load(), "en");
	const observed: string[] = [];
	const off = store.subscribe(() => { observed.push(`${store.getSnapshot().language}:${store.getSnapshot().saving}`); });
	failReads = true;
	assert.equal(await store.save("multi"), true);
	assert.equal(await store.getLanguage(), "multi");
	assert.equal(reads, 1);
	assert.equal(notifications, 1);
	assert(observed.includes("multi:true"));
	assert.equal(observed.at(-1), "multi:false");
	off();
});

test("ordinary loads and repeated recordings reuse the initial confirmed value", async () => {
	let reads = 0;
	const store = createDictationLanguageStore(async () => {
		reads++;
		if (reads > 1) throw new Error("should not reread");
		return Response.json({ settings: { version: 1, dictation: { language: "fr" } } });
	});
	assert.deepEqual(await Promise.all([store.getLanguage(), store.load()]), ["fr", "fr"]);
	for (let i = 0; i < 3; i++) {
		const unsubscribe = store.subscribe(() => {});
		assert.equal(await store.getLanguage(), "fr");
		assert.equal(await store.load(), "fr");
		unsubscribe();
	}
	assert.equal(reads, 1);
});

test("a failed external refresh invalidates the cache until a successful retry", async () => {
	let fail = false;
	const store = createDictationLanguageStore(async () => fail
		? Response.json({}, { status: 500 })
		: Response.json({ settings: { version: 1, dictation: { language: "pl" } } }));
	await store.load();
	fail = true;
	await assert.rejects(store.load(true), /Could not load/);
	await assert.rejects(store.getLanguage(), /Could not load/);
	fail = false;
	assert.equal(await store.getLanguage(), "pl");
	assert.equal(store.getSnapshot().error, null);
});

test("stale reads cannot overwrite a newer write and subscribers see busy before transport runs", async () => {
	let stale!: (response: Response) => void;
	let nextRead: Promise<Response> | undefined;
	const store = createDictationLanguageStore(async (_url, init) => {
		if (init?.method === "PUT") return Response.json({ settings: { version: 1, dictation: { language: "multi" } } });
		if (nextRead) { const response = nextRead; nextRead = undefined; return response; }
		return Response.json({ settings: { version: 1, dictation: { language: "pl" } } });
	});
	await store.load();
	nextRead = new Promise((resolve) => { stale = resolve; });
	const oldRead = store.load(true);
	await Promise.resolve();
	let startedDuringPublish: Promise<string> | undefined;
	const off = store.subscribe(() => {
		if (store.getSnapshot().saving && !startedDuringPublish) startedDuringPublish = store.getLanguage();
	});
	assert.equal(await store.save("multi"), true);
	stale(Response.json({ settings: { version: 1, dictation: { language: "pl" } } }));
	assert.equal(await oldRead, "multi");
	assert.equal(await startedDuringPublish, "multi");
	assert.equal(store.getSnapshot().language, "multi");
	off();
});

for (const newestFirst of [false, true]) test(`overlapping reads keep the newest value, newest resolves first: ${newestFirst}`, async () => {
	const responses: ((response: Response) => void)[] = [];
	const store = createDictationLanguageStore(() => new Promise((resolve) => { responses.push(resolve); }));
	const first = store.load();
	await Promise.resolve();
	const second = store.load(true);
	await Promise.resolve();
	const old = Response.json({ settings: { version: 1, dictation: { language: "pl" } } });
	const fresh = Response.json({ settings: { version: 1, dictation: { language: "multi" } } });
	if (newestFirst) { responses[1]!(fresh); responses[0]!(old); }
	else { responses[0]!(old); responses[1]!(fresh); }
	assert.deepEqual(await Promise.all([first, second]), ["multi", "multi"]);
	assert.equal(await store.getLanguage(), "multi");
});

test("capture also waits for a write initiated as a pending read publishes its result", async () => {
	const store = createDictationLanguageStore(async (_url, init) => Response.json({ settings: {
		version: 1, dictation: { language: init?.method === "PUT" ? "multi" : "en" },
	} }));
	let started = false;
	const off = store.subscribe(() => {
		if (!started && store.getSnapshot().language === "en") {
			started = true;
			void store.save("multi");
		}
	});
	assert.equal(await store.getLanguage(), "multi");
	off();
});

/** A fake settings server that merges each dictation write by field, like the route. */
function mergingServer(dictation: DictationSettings, bodies: unknown[], hold?: () => Promise<void>) {
	let stored = dictation;
	return async (_url: string | URL | Request, init?: RequestInit) => {
		if (init?.method === "PUT") {
			const body = JSON.parse(init.body as string);
			bodies.push(body);
			await hold?.();
			const parsed = parseDictationSettingsBody(body);
			assert(parsed.ok);
			stored = mergeDictationSettings(stored, parsed.settings);
			return Response.json({ settings: { version: 1, dictation: stored } });
		}
		return Response.json({ settings: { version: 1, dictation: stored }, dictationDefaults: { service: "deepgram", url: "", model: "whisper-1" } });
	};
}

test("a refresh asked for during a save that then fails still reads the settings", async () => {
	let service: "deepgram" | "local" = "deepgram";
	let gets = 0;
	let failSave: () => void = () => {};
	const store = createDictationLanguageStore(async (_url, init) => {
		if (init?.method === "PUT") {
			await new Promise<void>((resolve) => { failSave = resolve; });
			return Response.json({ error: "no" }, { status: 500 });
		}
		gets++;
		return Response.json({ settings: { version: 1, dictation: { language: "en", service, url: "http://site:9000/v1" } }, dictationDefaults: { service: "deepgram", url: "", model: "whisper-1" } });
	});
	assert.equal((await store.getDictation()).service, "deepgram");
	// Another tab switches the site to Local Server while this tab saves a language.
	service = "local";
	const saving = store.save("fr");
	const refreshed = store.load(true);
	await new Promise((resolve) => setImmediate(resolve));
	failSave();
	assert.equal(await saving, false);
	await refreshed;
	assert.equal(gets, 2, "the refresh reads after the failed save");
	assert.equal((await store.getDictation()).service, "local");
});

test("a language save sends only the language, so the service, address and model survive", async () => {
	const bodies: unknown[] = [];
	const store = createDictationLanguageStore(mergingServer({ language: "pl", service: "local", url: "http://site:9000/v1", model: "small" }, bodies));
	assert.deepEqual(await store.getDictation(), { language: "pl", service: "local", url: "http://site:9000/v1" });
	assert.equal(await store.save("multi"), true);
	assert.deepEqual(bodies, [{ language: "multi" }]);
	assert.deepEqual(store.getSnapshot().section, { language: "multi", service: "local", url: "http://site:9000/v1", model: "small" });
	assert.equal(await store.saveSettings({ service: null }), true);
	assert.deepEqual(bodies.at(-1), { service: null });
	assert.deepEqual(await store.getDictation(), { language: "multi", service: "deepgram", url: "http://site:9000/v1" }, "a cleared service falls back to the environment");
});

test("two saves started close together both apply, in order", async () => {
	const bodies: unknown[] = [];
	let release!: () => void;
	const first = new Promise<void>((done) => { release = done; });
	let held = false;
	const store = createDictationLanguageStore(mergingServer({ language: "pl" }, bodies, () => {
		if (held) return Promise.resolve();
		held = true;
		return first;
	}));
	await store.load();
	const url = store.saveSettings({ url: "http://site:9000/v1" });
	const language = store.save("fr");
	assert.equal(store.getSnapshot().saving, true);
	await new Promise((done) => setTimeout(done, 10));
	assert.deepEqual(bodies, [{ url: "http://site:9000/v1" }], "the second write waits for the first");
	release();
	assert.deepEqual(await Promise.all([url, language]), [true, true]);
	assert.deepEqual(bodies, [{ url: "http://site:9000/v1" }, { language: "fr" }]);
	assert.deepEqual(store.getSnapshot().section, { language: "fr", url: "http://site:9000/v1" });
	assert.equal(store.getSnapshot().saving, false);
	assert.equal(await store.getLanguage(), "fr");
});

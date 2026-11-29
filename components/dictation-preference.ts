"use client";

import { useSyncExternalStore } from "react";
import {
	dictationEnvDefaults, FACTORY_SETTINGS, isDictationService, resolveDictation, sanitizeUserSettings,
	type DictationDefaults, type DictationLanguage, type DictationService, type DictationSettings, type DictationSettingsPatch,
	type UserSettings,
} from "@/src/core";
import { notifySettingsSaved, onSettingsSaved } from "@/components/settings-signal";

const INITIAL = {
	language: undefined as DictationLanguage | undefined,
	/** The stored dictation section, as the last read or confirmed write returned it. */
	section: undefined as DictationSettings | undefined,
	/** The environment's service, address and model, from the settings payload. */
	defaults: undefined as DictationDefaults | undefined,
	saving: false,
	error: null as string | null,
	/** A failed service, address or model save. */
	settingsError: null as string | null,
};

const FALLBACK_DEFAULTS = dictationEnvDefaults({});

function readDefaults(value: unknown): DictationDefaults | undefined {
	if (value === null || typeof value !== "object") return;
	const { service, url, model } = value as Record<string, unknown>;
	if (!isDictationService(service) || typeof url !== "string" || typeof model !== "string") return;
	return { service, url, model };
}

/** One confirmed preference and one write in flight, shared by every surface.
 * The factory keeps transport tests isolated without a second persistence path.
 */
export function createDictationLanguageStore(request: typeof fetch, saved: () => void = () => {}) {
	let snapshot = INITIAL;
	let reading: Promise<DictationLanguage> | null = null;
	/** The last queued write; each new write waits for it. */
	let writing: Promise<boolean> | null = null;
	let pendingWrites = 0;
	let revision = 0;
	let needsRead = true;
	const listeners = new Set<() => void>();
	const publish = (patch: Partial<typeof INITIAL>) => {
		snapshot = { ...snapshot, ...patch };
		for (const listener of listeners) listener();
	};

	function load(refresh = false): Promise<DictationLanguage> {
		if (writing) {
			// A refresh asked for during a save still reads once the save has
			// settled, because a failed save confirms nothing.
			if (refresh) return writing.then(() => load(true));
			return getLanguage();
		}
		if (reading && !refresh) return reading;
		if (!refresh && !needsRead && snapshot.language !== undefined) return Promise.resolve(snapshot.language);
		const version = ++revision;
		needsRead = true;
		reading = Promise.resolve().then(async () => {
			try {
				const res = await request("/api/settings");
				if (!res.ok) throw new Error();
				const body = await res.json() as { settings: UserSettings | null; dictationDefaults?: unknown };
				if (!("settings" in body)) throw new Error();
				const record = sanitizeUserSettings(body.settings);
				if (body.settings !== null && record === null) throw new Error();
				if (version !== revision) return getLanguage();
				const language = record?.dictation?.language ?? FACTORY_SETTINGS.dictation.language;
				needsRead = false;
				publish({ language, section: record?.dictation ?? {}, defaults: readDefaults(body.dictationDefaults), error: null });
				return language;
			} catch {
				if (version !== revision) return getLanguage();
				const message = "Could not load dictation language. Try again.";
				publish({ error: message });
				throw new Error(message);
			} finally {
				if (version === revision) reading = null;
			}
		});
		return reading;
	}

	/** Sends one changed field. Writes queue behind each other, so two saves
	 *  started close together both apply, in order. */
	function write(patch: DictationSettingsPatch, failure: { error: string } | { settingsError: string }): Promise<boolean> {
		if (snapshot.language === undefined) return Promise.resolve(false);
		revision++;
		reading = null;
		pendingWrites++;
		const languageWrite = "error" in failure;
		const cleared = languageWrite ? { error: null } : { settingsError: null };
		const run: Promise<boolean> = (writing ?? Promise.resolve()).then(async () => {
			try {
				const res = await request("/api/settings/dictation", {
					method: "PUT", headers: { "Content-Type": "application/json" },
					body: JSON.stringify(patch),
				});
				if (!res.ok) {
					// The address and model rows show the route's reason; the language row keeps its own line.
					const rejected = await res.json().catch(() => null) as { error?: unknown } | null;
					throw new Error(!languageWrite && typeof rejected?.error === "string" ? rejected.error : "");
				}
				const body = await res.json() as { settings: UserSettings };
				const record = sanitizeUserSettings(body.settings);
				if (!record) throw new Error();
				const confirmed = record.dictation ?? {};
				const language = confirmed.language ?? FACTORY_SETTINGS.dictation.language;
				if (patch.language && confirmed.language !== patch.language) throw new Error();
				needsRead = false;
				publish({ language, section: confirmed, ...cleared });
				saved();
				return true;
			} catch (e) {
				const detail = e instanceof Error ? e.message : "";
				publish("error" in failure ? { error: failure.error } : { settingsError: detail || failure.settingsError });
				return false;
			} finally {
				if (writing === run) writing = null;
				publish({ saving: --pendingWrites > 0 });
			}
		});
		writing = run;
		publish({ saving: true, ...cleared });
		return run;
	}

	function save(language: DictationLanguage): Promise<boolean> {
		return write({ language }, { error: "Could not save dictation language. Try again." });
	}

	/** Saves the service, address or model. A null field clears that override. */
	function saveSettings(patch: Pick<DictationSettingsPatch, "service" | "url" | "model">): Promise<boolean> {
		return write(patch, { settingsError: "Could not save dictation settings. Try again." });
	}

	async function getLanguage(): Promise<DictationLanguage> {
		for (;;) {
			if (writing) await writing;
			else if (reading) await reading;
			else if (needsRead || snapshot.language === undefined) await load();
			else return snapshot.language;
		}
	}

	/** The confirmed language, the service a recording uses and the Local Server address. */
	async function getDictation(): Promise<{ language: DictationLanguage; service: DictationService; url: string }> {
		const language = await getLanguage();
		const { service, url } = resolveDictation(snapshot.section, snapshot.defaults ?? FALLBACK_DEFAULTS);
		return { language, service, url };
	}

	return {
		load, save, saveSettings, getLanguage, getDictation,
		getSnapshot: () => snapshot,
		getServerSnapshot: () => INITIAL,
		subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
	};
}

let announcingSave = false;
const store = createDictationLanguageStore((...args) => fetch(...args), () => {
	// All our readers already received the confirmed PUT response. Keep the
	// repo's notification contract without depending on a redundant GET.
	announcingSave = true;
	try { notifySettingsSaved("dictation"); } finally { announcingSave = false; }
});
let readers = 0;
let stopSignals: (() => void) | undefined;

function subscribe(listener: () => void) {
	const off = store.subscribe(listener);
	if (readers++ === 0) {
		stopSignals = onSettingsSaved((section) => {
			if (section === "dictation" && !announcingSave) void store.load(true).catch(() => {});
		});
		// A confirmed preference lives for the window, not the page. Navigation
		// and reopening Settings must not add a new network failure point.
		void store.getLanguage().catch(() => {});
	}
	return () => { off(); if (--readers === 0) { stopSignals?.(); stopSignals = undefined; } };
}

export function useDictationLanguage() {
	const snapshot = useSyncExternalStore(subscribe, store.getSnapshot, store.getServerSnapshot);
	return {
		...snapshot, load: store.load, save: store.save, saveSettings: store.saveSettings,
		getLanguage: store.getLanguage, getDictation: store.getDictation,
	};
}

/**
 * Server-side persistence for THE user settings record (settings-storage
 * wave, 2026-09-19): data/settings.json (config.SETTINGS_FILE), under the
 * LH_DATA_DIR seam — read-modify-write, NOT a ledger. Non-secret product
 * preferences only; secrets stay in auth.json / .env.local.
 *
 * This adapter OWNS the lazy migrations:
 *  1. schema-version bumps (CURRENT_SETTINGS_VERSION) slot in here — the
 *     chain is empty today (v1 is the first shape); pure additions never
 *     bump, so an up-to-date file is always a no-op pass-through.
 *    (The legacy default-settings.json fold died with the chat section —
 *     per-session models, owner 2026-09-28.)
 *
 * Everything off disk is sanitized (core/settings.ts) before it reaches a
 * caller; everything written was already validated by the routes
 * (settings-body.ts) and is sanitized here again — the file can never hold
 * a value that would silently shift a knob.
 */

import fs from "node:fs";
import path from "node:path";
import { SETTINGS_FILE, SHARED_PROVIDER_SETTINGS_FILE } from "../../config.ts";
import {
	sanitizeUserSettings,
	type UserSettings,
} from "../core/settings.ts";
import type { SettingsStore } from "../core/ports.ts";
import { providerConnection, SHARED_PROVIDER_SECTIONS } from "../core/provider-role.ts";
import { isDictationEngineId } from "../core/dictation.ts";
import { writeFileAtomicSync } from "./atomic-write.ts";
import { parseFileAccessSettings, type FileAccessSettingsResult } from "../core/file-access.ts";

const FILE_ACCESS_ERROR = "File-access configuration cannot be read reliably. Learner-file access is blocked. Repair File access in Settings → Agent → Tools.";

/** Separate strict view: the ordinary settings API keeps its historical
 * null/default behavior, but source access must distinguish absent prefs
 * from existing corrupt/unreadable settings. Never expose raw JSON/errors. */
function fileAccessFromRecord(raw: unknown): FileAccessSettingsResult {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: FILE_ACCESS_ERROR };
	const agent = (raw as Record<string, unknown>).agent;
	if (agent === undefined) return { ok: true, settings: { restricted: false, folders: [] } };
	if (!agent || typeof agent !== "object" || Array.isArray(agent)) return { ok: false, error: FILE_ACCESS_ERROR };
	const value = (agent as Record<string, unknown>).fileAccess;
	if (value === undefined) return { ok: true, settings: { restricted: false, folders: [] } };
	const parsed = parseFileAccessSettings(value);
	if (!parsed.ok || parsed.settings.folders.some((folder) => folder !== "~" && !folder.startsWith("~/") && !path.isAbsolute(folder))) {
		return { ok: false, error: FILE_ACCESS_ERROR };
	}
	return parsed;
}

/** ENOENT from a dangling settings/ancestor symlink is NOT first boot.
 * Find the nearest existing entry and verify its directory is usable. */
function settingsAreAbsent(file: string): boolean {
	let candidate = file;
	for (;;) {
		try { fs.lstatSync(/* turbopackIgnore: true */ candidate); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
			const parent = path.dirname(candidate);
			if (parent === candidate) return false;
			candidate = parent;
			continue;
		}
		if (candidate === file) return false;
		try {
			if (!fs.statSync(/* turbopackIgnore: true */ candidate).isDirectory()) return false;
			fs.accessSync(/* turbopackIgnore: true */ candidate, fs.constants.R_OK | fs.constants.X_OK);
			return true;
		} catch { return false; }
	}
}

export function readFileAccessSettings(): FileAccessSettingsResult {
	let raw: string;
	try { raw = fs.readFileSync(SETTINGS_FILE, "utf-8"); }
	catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT" && settingsAreAbsent(SETTINGS_FILE)
			? { ok: true, settings: { restricted: false, folders: [] } }
			: { ok: false, error: FILE_ACCESS_ERROR };
	}
	try { return fileAccessFromRecord(JSON.parse(raw)); }
	catch { return { ok: false, error: FILE_ACCESS_ERROR }; }
}

function pickShared(record: UserSettings | null): Partial<UserSettings> {
	const shared: Partial<UserSettings> = Object.fromEntries(SHARED_PROVIDER_SECTIONS.flatMap((name) => record?.[name] === undefined ? [] : [[name, record[name]]]));
	if (record?.dictation) {
		const routing = { ...record.dictation };
		delete routing.language;
		if (Object.keys(routing).length) shared.dictation = routing;
	}
	return shared;
}
function withoutShared(record: UserSettings): UserSettings {
	const local = { ...record };
	for (const name of SHARED_PROVIDER_SECTIONS) delete local[name];
	if (local.dictation?.language !== undefined) local.dictation = { language: local.dictation.language };
	else delete local.dictation;
	return local;
}

function withShared(local: UserSettings, shared: Partial<UserSettings>): UserSettings {
	const merged = { ...local, ...shared };
	if (shared.dictation) merged.dictation = { ...shared.dictation, ...local.dictation };
	return merged;
}

/** Validate the unsanitized routing choice: a genuinely absent engine is
 * eligible for the legacy Deepgram default; a malformed explicit choice
 * must never be silently converted to that default. */
function dictationRoutingValid(raw: unknown): boolean {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
	const dictation = (raw as Record<string, unknown>).dictation;
	if (dictation === undefined) return true;
	if (!dictation || typeof dictation !== "object" || Array.isArray(dictation)) return false;
	const engine = (dictation as Record<string, unknown>).engine;
	return engine === undefined || isDictationEngineId(engine);
}

type SettingsSnapshot = { settings: UserSettings | null; dictationRoutingValid: boolean };

/** One disk snapshot, with provider sections taken from the primary instance
 * when instances share providers. Local copies of those sections are ignored.
 * Keep the ordinary settings API's sanitized defaults, but report whether the
 * raw engine choice can safely determine audio routing. */
export function readSettingsSnapshot(): SettingsSnapshot {
	const local = readSnapshot(SETTINGS_FILE);
	if (!providerConnection()) return local;
	const primary = readSnapshot(SHARED_PROVIDER_SETTINGS_FILE);
	const shared = pickShared(primary.settings);
	const settings = !local.settings && Object.keys(shared).length === 0
		? null
		: withShared(withoutShared(local.settings ?? { version: 1 }), shared);
	return { settings, dictationRoutingValid: primary.dictationRoutingValid };
}

function readSnapshot(file: string): SettingsSnapshot {
	let raw: string;
	try {
		raw = fs.readFileSync(/* turbopackIgnore: true */ file, "utf-8");
	} catch (error) {
		return { settings: null, dictationRoutingValid: (error as NodeJS.ErrnoException).code === "ENOENT" && settingsAreAbsent(file) };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { settings: null, dictationRoutingValid: false };
	}
	const record = sanitizeUserSettings(parsed);
	if (!record) return { settings: null, dictationRoutingValid: false };
	if (!fileAccessFromRecord(parsed).ok) {
		// Unrelated section writes carry this safe placeholder, not a dropped
		// malformed policy that would silently restore unrestricted reads.
		record.agent = { ...record.agent, fileAccess: { restricted: true, folders: [] } };
	}
	// Version chain (empty today): a future v2 migration slots in here —
	// `if (record.version > CURRENT_SETTINGS_VERSION) …`. Unknown NEWER
	// versions pass through untouched (the sanitizer preserved unknowns).
	return { settings: record, dictationRoutingValid: dictationRoutingValid(parsed) };
}

/** The persisted record, retaining its historical null/default semantics. */
export function readSettings(): UserSettings | null {
	return readSettingsSnapshot().settings;
}

/** Persist the record (sanitized). Returns what was written. */
export function writeSettings(raw: unknown): UserSettings {
	const settings = sanitizeUserSettings(raw);
	if (!settings) throw new Error("settings record must be a JSON object");
	if (!readFileAccessSettings().ok && settings.agent?.fileAccess === undefined) {
		// A whole-file corruption cannot be carried by readSettings (null).
		// Saving another preference repairs it into a BLOCKED policy unless
		// the write explicitly supplies a valid file-access preference.
		settings.agent = { ...settings.agent, fileAccess: { restricted: true, folders: [] } };
	}
	const role = providerConnection()?.role;
	// Provider sections live only in the shared file; a secondary never stores a copy.
	const local = role ? withoutShared(settings) : settings;
	fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
	writeFileAtomicSync(SETTINGS_FILE, JSON.stringify(local, null, "\t"), { allowInPlaceFallback: true });
	// Last, so a failed save never reaches the other instance.
	if (role === "primary") {
		const next = pickShared(settings);
		if (JSON.stringify(next) !== JSON.stringify(pickShared(readSnapshot(SHARED_PROVIDER_SETTINGS_FILE).settings))) {
			fs.mkdirSync(path.dirname(SHARED_PROVIDER_SETTINGS_FILE), { recursive: true });
			writeFileAtomicSync(SHARED_PROVIDER_SETTINGS_FILE, JSON.stringify({ version: settings.version, ...next }, null, "\t"), { mode: 0o600 });
		}
	}
	return role === "secondary" ? withShared(local, pickShared(readSnapshot(SHARED_PROVIDER_SETTINGS_FILE).settings)) : settings;
}

/** The typed adapter (core/ports.ts SettingsStore), for the composition root. */
export const settingsStore: SettingsStore = {
	readSettings,
	writeSettings,
};

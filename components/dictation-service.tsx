"use client";

import { useEffect, useRef, useState } from "react";
import { DICTATION_SERVICES, dictationEnvDefaults, resolveDictation, type DictationService } from "@/src/core";
import { MenuShell } from "@/components/menu-shell";
import { CommitInput, SettingsMenuTrigger, SettingsRow } from "@/components/settings/controls";
import { useDictationLanguage } from "@/components/dictation-preference";

/** The Settings row the no-address error opens, named after its environment variable. */
export const DICTATION_ADDRESS_ROW = "LH_STT_URL";

const FALLBACK_DEFAULTS = dictationEnvDefaults({});

/** The service a recording uses, or undefined until the settings arrive. */
export function useDictationService(): DictationService | undefined {
	const { language, section, defaults } = useDictationLanguage();
	return language === undefined ? undefined : resolveDictation(section, defaults ?? FALLBACK_DEFAULTS).service;
}

export function DictationServiceSetting() {
	const { language, section, saving, load, saveSettings } = useDictationLanguage();
	const service = useDictationService();
	const [open, setOpen] = useState(false);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const label = DICTATION_SERVICES.find((item) => item.id === service)?.label ?? "—";
	const pick = async (id: DictationService) => {
		if (saving || language === undefined) return;
		if (section?.service === id || await saveSettings({ service: id })) {
			setOpen(false);
			triggerRef.current?.focus();
		}
	};

	return <SettingsRow label="Dictation Service" testid="row-dictation-service">
		<SettingsMenuTrigger
			ref={triggerRef}
			value={label}
			data-testid="dictation-service"
			aria-label={`Dictation service: ${label}`}
			aria-expanded={open}
			disabled={saving}
			onClick={() => {
				setOpen((value) => !value);
				if (language === undefined) void load().catch(() => {});
			}}
			className="min-w-20 max-w-[65%]"
		/>
		{open && <MenuShell
			anchorRef={triggerRef}
			testid="dictation-service-menu"
			onClose={(reason) => { setOpen(false); if (reason === "escape") triggerRef.current?.focus(); return "closed"; }}
			preferredSide="down"
			menuClass="flex w-48 flex-col gap-0.5 rounded-xl border border-border bg-card p-2 text-xs shadow-xl"
		>
			{DICTATION_SERVICES.map((item) => <button
				key={item.id}
				type="button"
				data-testid={`dictation-service-${item.id}`}
				aria-pressed={service === item.id}
				disabled={saving || language === undefined}
				onClick={() => { void pick(item.id); }}
				className={`flex justify-between gap-2 rounded-lg px-2 py-2 text-left text-card-foreground transition-colors hover:bg-muted ${service === item.id ? "bg-muted/60" : ""}`}
			>
				<span>{item.label}</span>{service === item.id && <span aria-hidden>✓</span>}
			</button>)}
		</MenuShell>}
	</SettingsRow>;
}

/** Server Address and Model. Each field overrides its environment value
 *  when filled in and falls back to it when empty. */
export function DictationServerSettings({ focusAddress, dimmed }: { focusAddress: boolean; dimmed: boolean }) {
	const { language, section, defaults, settingsError, saveSettings } = useDictationLanguage();
	const env = defaults ?? FALLBACK_DEFAULTS;
	const unavailable = language === undefined;
	useEffect(() => {
		if (!focusAddress) return;
		const input = document.querySelector<HTMLInputElement>('[data-testid="dictation-url"]');
		input?.scrollIntoView?.({ block: "center" });
		input?.focus();
	}, [focusAddress]);

	return <>
		<SettingsRow label="Server Address" hint="Base address of an OpenAI-compatible transcription server." testid="row-dictation-url" dimmed={dimmed}>
			<CommitInput
				value={section?.url ?? ""}
				placeholder={env.url || undefined}
				ariaLabel="Server address"
				testid="dictation-url"
				disabled={unavailable}
				onCommit={(next) => saveSettings({ url: next || undefined })}
			/>
		</SettingsRow>
		<SettingsRow label="Model" testid="row-dictation-model" dimmed={dimmed}>
			<CommitInput
				value={section?.model ?? ""}
				placeholder={env.model}
				ariaLabel="Dictation model"
				testid="dictation-model"
				disabled={unavailable}
				onCommit={(next) => saveSettings({ model: next || undefined })}
			/>
		</SettingsRow>
		{settingsError && <p role="alert" data-testid="dictation-settings-error" className="px-1 text-xs text-error">{settingsError}</p>}
	</>;
}

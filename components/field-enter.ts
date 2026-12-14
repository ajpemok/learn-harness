import { useSyncExternalStore } from "react";

const query = "(pointer: coarse)";

function touchKeyboard() {
	return typeof window !== "undefined" && !window.navigator?.userAgent?.includes("Electron") && !!window.matchMedia?.(query).matches;
}

function subscribe(notify: () => void) {
	const media = window.matchMedia?.(query);
	media?.addEventListener("change", notify);
	return () => media?.removeEventListener("change", notify);
}

// The custom choice normally uses a single-line editor. On touch it needs
// to accept the newline that the other answer fields already support.
export function useTouchKeyboard() {
	return useSyncExternalStore(subscribe, touchKeyboard, () => false);
}

export function fieldEnterSubmits(event: Pick<KeyboardEvent, "ctrlKey" | "metaKey" | "shiftKey">, touch = touchKeyboard()) {
	return event.ctrlKey || event.metaKey || (!event.shiftKey && !touch);
}

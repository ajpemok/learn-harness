export type SidebarMode = "inline" | "drawer" | "suppressed";

export function sidebarOpen(mode: SidebarMode, preference: boolean, drawerOpen: boolean) {
	return mode === "drawer" ? drawerOpen : mode === "inline" && preference;
}

export function sidebarToggle(mode: SidebarMode, preference: boolean) {
	if (mode === "drawer") return "toggle-drawer";
	if (mode === "suppressed" && !preference) return "expand-window";
	return "toggle-preference";
}

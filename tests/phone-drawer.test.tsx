import React, { act } from "react";
import assert from "node:assert/strict";
import { test } from "node:test";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime.js";
import { AppShell, SidebarProvider, SidebarToggle } from "../components/sidebar.tsx";
import { mountPluginChrome } from "./helpers/plugin-chrome.tsx";

(globalThis as Record<string, unknown>).React = React;

test("the drawer isolates the page, restores focus and leaves the inline preference alone", async () => {
	const writes: string[] = [];
	const shell = (path: string) => <PathnameContext.Provider value={path}>
		<SidebarProvider><AppShell><SidebarToggle key={path} /></AppShell></SidebarProvider>
	</PathnameContext.Provider>;
	const fixture = await mountPluginChrome({ activate() {} }, shell("/"), {
		prepareDom({ window }) {
			const saved = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
			const observer = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
			Object.assign(globalThis, { ResizeObserver: class { observe() {} disconnect() {} } });
			Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
				getItem: (key: string) => key === "lh:sidebar-open" ? "1" : null,
				setItem: (key: string) => writes.push(key),
			} });
			Object.defineProperties(window.HTMLElement.prototype, {
				clientHeight: { configurable: true, value: 320 },
				scrollHeight: { configurable: true, value: 320 },
			});
			const style = window.getComputedStyle;
			window.getComputedStyle = element => Object.assign(style(element), {
				getPropertyValue: (name: string) => name === "--lh-drawer" ? "1" : "",
			});
			return () => {
				if (observer) Object.defineProperty(globalThis, "ResizeObserver", observer);
				else Reflect.deleteProperty(globalThis, "ResizeObserver");
				if (saved) Object.defineProperty(globalThis, "localStorage", saved);
				else Reflect.deleteProperty(globalThis, "localStorage");
			};
		},
	});
	try {
		const { document } = fixture;
		const open = () => document.querySelector<HTMLButtonElement>("[data-sidebar-toggle]")!;
		const aside = document.querySelector("aside.sidebar-motion")!;
		const main = document.querySelector("main")!;
		assert.ok(aside.hasAttribute("inert"));
		for (const reason of ["Escape", "backdrop", "navigation"]) {
			await act(async () => open().focus());
			await fixture.click(open());
			assert.equal(document.activeElement, aside);
			assert.ok(main.hasAttribute("inert"));
			if (reason === "Escape") {
				const event = new window.Event("keydown", { bubbles: true, cancelable: true });
				await act(async () => { aside.dispatchEvent(Object.assign(event, { key: "Escape" })); });
			} else if (reason === "backdrop") {
				const backdrop = document.querySelector('[data-testid="sidebar-backdrop"]')!;
				await act(async () => {
					for (const type of ["pointerdown", "pointerup", "click"]) {
						backdrop.dispatchEvent(Object.assign(new window.Event(type, { bubbles: true }), {
							isPrimary: true, pointerId: 1, pointerType: "touch", button: 0,
						}));
					}
				});
			} else {
				await fixture.render(shell("/chat/new"));
			}
			assert.ok(aside.hasAttribute("inert"), reason);
			assert.ok(!main.hasAttribute("inert"), reason);
			assert.equal(document.activeElement, open(), reason);
			assert.ok(!writes.includes("lh:sidebar-open"), reason);
		}
	} finally {
		await fixture.close();
	}
});

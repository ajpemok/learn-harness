import assert from "node:assert/strict";
import { test } from "node:test";
import { sidebarOpen, sidebarToggle } from "../components/sidebar-state.ts";
import { fieldEnterSubmits } from "../components/field-enter.ts";

test("drawer visibility and toggles are independent of the saved preference", () => {
	for (const saved of [false, true]) {
		assert.equal(sidebarOpen("drawer", saved, false), false);
		assert.equal(sidebarToggle("drawer", saved), "toggle-drawer");
		assert.equal(sidebarOpen("drawer", saved, true), true);
		assert.equal(sidebarOpen("inline", saved, true), saved);
		assert.equal(sidebarToggle("inline", saved), "toggle-preference");
		assert.equal(sidebarOpen("suppressed", saved, true), false);
	}
	assert.equal(sidebarToggle("suppressed", false), "expand-window");
});

test("plain Enter inserts a newline on touch and submits with a mouse", () => {
	const plain = { shiftKey: false, ctrlKey: false, metaKey: false };
	assert.equal(fieldEnterSubmits(plain, true), false);
	assert.equal(fieldEnterSubmits(plain, false), true);
	for (const touch of [false, true]) {
		assert.equal(fieldEnterSubmits({ ...plain, shiftKey: true }, touch), false);
		assert.equal(fieldEnterSubmits({ ...plain, ctrlKey: true }, touch), true);
		assert.equal(fieldEnterSubmits({ ...plain, metaKey: true }, touch), true);
	}
});

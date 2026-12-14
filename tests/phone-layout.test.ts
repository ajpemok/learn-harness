import assert from "node:assert/strict";
import { test } from "node:test";
import { sidebarOpen, sidebarToggle } from "../components/sidebar-state.ts";
import { computePopupPlacement } from "../components/anchored-popup-placement.ts";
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

test("a wide menu fits either edge and flips above the keyboard", () => {
	const viewport = { width: 370, height: 320 };
	for (const align of ["left", "right"] as const) {
		const rect = { top: 270, bottom: 310, left: 4, right: 366 };
		const result = computePopupPlacement(rect, viewport, 540, "down", align, { width: 480 });
		assert.deepEqual(result.style, { left: 8, maxWidth: 354, bottom: 54 });
		assert.equal(result.maxHeight, 192);
		assert.equal(result.side, "up");
	}
});

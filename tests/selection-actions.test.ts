import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { observeSelectionActions, isSelectionRectVisible, resolveSelectionActionPosition } from "../components/selection-actions.ts";

const bounds = { left: 100, top: 50, right: 700, bottom: 650 };
const viewport = { width: 1000, height: 800 };

describe("resolveSelectionActionPosition", () => {
	it("prefers the pointer", () => {
		assert.deepEqual(resolveSelectionActionPosition({ bounds, selectionRect: { left: 200, top: 100, right: 300, bottom: 120 }, pointer: { x: 250, y: 110 }, viewport }), { x: 250, y: 110 });
	});
	it("falls back to the right end of the last line, 4px below", () => {
		assert.deepEqual(resolveSelectionActionPosition({ bounds, selectionRect: { left: 200, top: 100, right: 300, bottom: 120 }, pointer: null, viewport }), { x: 300, y: 124 });
	});
	it("falls back to the top right of the bounds without a rect", () => {
		assert.deepEqual(resolveSelectionActionPosition({ bounds, selectionRect: null, pointer: null, viewport }), { x: 560, y: 62 });
	});
	it("clamps 8px inside the bounds and the window", () => {
		assert.deepEqual(resolveSelectionActionPosition({ bounds, selectionRect: null, pointer: { x: 5, y: 900 }, viewport }), { x: 108, y: 642 });
	});
});

describe("isSelectionRectVisible", () => {
	it("needs a positive-area intersection with every clip", () => {
		const rect = { left: 10, top: 10, right: 50, bottom: 20 };
		assert.equal(isSelectionRectVisible(rect, [{ left: 0, top: 0, right: 100, bottom: 100 }]), true);
		assert.equal(isSelectionRectVisible(rect, [{ left: 50, top: 0, right: 100, bottom: 100 }]), false);
		assert.equal(isSelectionRectVisible(rect, [{ left: 0, top: 0, right: 100, bottom: 100 }, { left: 0, top: 20, right: 100, bottom: 30 }]), false);
	});
});

for (const end of ["pointerup", "pointercancel"]) {
	it(`shows touch selection after ${end} without a mouseup`, () => {
		const shown: unknown[] = [];
		const pending = new Set<() => void>();
		const view = Object.assign(new EventTarget(), {
			setTimeout(callback: () => void) { pending.add(callback); return callback; },
			clearTimeout(callback: () => void) { pending.delete(callback); },
			requestAnimationFrame(callback: () => void) { callback(); },
		});
		const document = Object.assign(new EventTarget(), { defaultView: view, closest: () => null });
		const element = Object.assign(new EventTarget(), { ownerDocument: document, contains: () => true });
		const observer = observeSelectionActions({
			element: element as unknown as HTMLElement, getActionElement: () => null, restoreAfterScroll: false,
			onSelection: point => shown.push(point), onDismiss: () => {},
		});
		document.dispatchEvent(Object.assign(new Event("pointerdown"), { pointerType: "touch", button: 0 }));
		observer.selectionChanged();
		assert.equal(pending.size, 0);
		element.dispatchEvent(new Event("contextmenu"));
		(end === "pointerup" ? document : view).dispatchEvent(new Event(end));
		assert.equal(pending.size, 1);
		observer.selectionChanged();
		for (const callback of pending) callback();
		assert.deepEqual(shown, [null]);
		observer.dispose();
	});
}

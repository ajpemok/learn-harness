import { useRef, useState, type Dispatch, type PointerEvent, type RefObject, type SetStateAction } from "react";
import { zoomedGraphView, type Viewport } from "./pan-zoom";

type Point = { x: number; y: number };
type Size = { w: number; h: number };
type Gesture = PointerEvent<HTMLDivElement>;

export function usePanZoom(floor: number, box: Size, size: Size, atFloor: boolean,
	setView: Dispatch<SetStateAction<Viewport>>, adjusted: RefObject<boolean>) {
	const pointers = useRef(new Map<number, Point>());
	const draggedLinkRef = useRef<Element | null>(null);
	const activeLink = useRef<Element | null>(null);
	const [panning, setPanning] = useState(false);

	function startDrag(event: Gesture) {
		if (event.button !== 0 || (event.target as Element).closest("button")) return;
		const touch = event.pointerType === "touch" && !window.navigator.userAgent.includes("Electron");
		const link = (event.target as Element).closest("a");
		if (!touch && ((atFloor && !link) || pointers.current.size)) return;
		if (pointers.current.size >= 2 || !box.w || !box.h) return;
		if (!pointers.current.size) {
			draggedLinkRef.current = null;
			activeLink.current = link;
		} else {
			draggedLinkRef.current = activeLink.current;
		}
		pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
		(link ?? event.currentTarget).setPointerCapture(event.pointerId);
		setPanning(true);
		if (!atFloor) event.currentTarget.classList.add("cursor-grabbing");
	}

	function moveDrag(event: Gesture) {
		const previous = pointers.current.get(event.pointerId);
		if (!previous) return;
		const next = { x: event.clientX, y: event.clientY };
		if (next.x === previous.x && next.y === previous.y) return;
		draggedLinkRef.current = activeLink.current;
		pointers.current.set(event.pointerId, next);
		const other = Array.from(pointers.current.values()).find(point => point !== next);
		if (!other && atFloor) return;
		adjusted.current = true;

		const dx = next.x - previous.x;
		const dy = next.y - previous.y;
		if (!other) {
			setView(view => ({ ...view, x: view.x + dx, y: view.y + dy }));
			return;
		}
		const distance = (p: Point) => Math.hypot(p.x - other.x, p.y - other.y);
		const factor = distance(next) / Math.max(1, distance(previous));
		const rect = event.currentTarget.getBoundingClientRect();
		const focus = { x: (other.x + previous.x) / 2 - rect.left, y: (other.y + previous.y) / 2 - rect.top };
		setView(view => {
			const zoomed = zoomedGraphView(view, factor, floor, focus, box, size);
			// Only one finger moved in this event, so the midpoint moved half as far.
			if (zoomed.zoom <= floor) return zoomed;
			return { ...zoomed, x: zoomed.x + dx / 2, y: zoomed.y + dy / 2 };
		});
	}

	function endDrag(event: Gesture) {
		if (!pointers.current.delete(event.pointerId) || pointers.current.size) return;
		setPanning(false);
		event.currentTarget.classList.remove("cursor-grabbing");
	}

	return { panning, startDrag, moveDrag, endDrag, draggedLinkRef };
}

import { EditorState, Extension, StateEffect, StateField, Transaction } from "@codemirror/state";
import { Decoration, DecorationSet, EditorView, layer, LayerMarker, WidgetType } from "@codemirror/view";
import type { Hunk } from "./diff";
import type { AnimationParams } from "./params";
import { Glyph, measureGlyphs, ParticleLayer, textWidth } from "./particles";

type Group = "pending" | "hidden" | "changed" | "flash" | "gap" | "claim";

interface DecoSpec {
	from: number;
	to: number;
	group: Group;
	cls: string;
	/** Which hunk a "hidden" mark belongs to, so it can be lifted on its own. */
	hid?: number;
	style?: string;
	/** For "claim" marks: the claim's number in the card, from 1. */
	claim?: number;
}

/** What we stash in a decoration's spec (CodeMirror types it as `any`). */
interface DecoMeta {
	group?: Group;
	hid?: number;
}
const metaOf = (d: Decoration) => d.spec as DecoMeta;

const addDecos = StateEffect.define<DecoSpec[]>();
const clearGroup = StateEffect.define<Group>();
const unhide = StateEffect.define<number>();
const setLock = StateEffect.define<boolean>();
/** Replace [from, to) of hunk `hid` with an empty inline box `width` px wide (animates via CSS). */
const setGap = StateEffect.define<{ hid: number; from: number; to: number; width: number; shiftMs: number }>();
const clearGap = StateEffect.define<number>();

class GapWidget extends WidgetType {
	constructor(
		readonly width: number,
		readonly shiftMs: number,
	) {
		super();
	}
	eq(other: GapWidget) {
		return other.width === this.width;
	}
	toDOM() {
		const el = createSpan({ cls: "np-gap" });
		el.style.setProperty("--np-shift", `${this.shiftMs}ms`);
		el.style.width = `${this.width}px`;
		return el;
	}
	// Reuse the element so the width change runs as a CSS transition.
	updateDOM(el: HTMLElement) {
		el.style.width = `${this.width}px`;
		return true;
	}
	ignoreEvent() {
		return true;
	}
}

const decoField = StateField.define<DecorationSet>({
	create: () => Decoration.none,
	update(decos, tr) {
		decos = decos.map(tr.changes);
		for (const e of tr.effects) {
			if (e.is(clearGroup)) {
				decos = decos.update({ filter: (_f, _t, d) => metaOf(d).group !== e.value });
			} else if (e.is(unhide)) {
				decos = decos.update({ filter: (_f, _t, d) => metaOf(d).hid !== e.value });
			} else if (e.is(clearGap)) {
				decos = decos.update({ filter: (_f, _t, d) => !(metaOf(d).group === "gap" && metaOf(d).hid === e.value) });
			} else if (e.is(setGap)) {
				const { hid, from, to, width, shiftMs } = e.value;
				const widget = new GapWidget(width, shiftMs);
				const deco =
					to > from
						? Decoration.replace({ widget, group: "gap", hid }).range(from, to)
						: Decoration.widget({ widget, side: 1, group: "gap", hid }).range(from);
				decos = decos.update({
					filter: (_f, _t, d) => !(metaOf(d).group === "gap" && metaOf(d).hid === hid),
					add: [deco],
					sort: true,
				});
			} else if (e.is(addDecos)) {
				const ranges = e.value
					.filter((s) => s.to > s.from)
					.map((s) => {
						const attributes: Record<string, string> = {};
						if (s.style) attributes.style = s.style;
						if (s.claim) attributes["data-np-claim"] = String(s.claim);
						return Decoration.mark({ class: s.cls, attributes, group: s.group, hid: s.hid }).range(s.from, s.to);
					});
				decos = decos.update({ add: ranges, sort: true });
			}
		}
		return decos;
	},
	// Outer decorations wrap every regular decoration, so hiding one of our marks
	// (opacity: 0) also hides syntax spans nested inside, like ==highlight== backgrounds.
	provide: (f) => EditorView.outerDecorations.from(f),
});

// ---------- Card ----------
// Drawn on a CodeMirror layer (a sibling of the content, inside the scroller)
// rather than as a widget in the text, so it floats over the following lines
// without being clipped by Obsidian's `contain: paint` on block widgets.

/** The card and the passage it belongs to; the range follows edits elsewhere in the note. */
export interface CardState {
	from: number;
	to: number;
	el: HTMLElement;
	/** Closed, but can be shown again. */
	hidden: boolean;
}

const setCard = StateEffect.define<CardState | null>();

const cardField = StateField.define<CardState | null>({
	create: () => null,
	update(value, tr) {
		for (const e of tr.effects) if (e.is(setCard)) return e.value;
		if (!value || !tr.docChanged) return value;
		return { ...value, from: tr.changes.mapPos(value.from, 1), to: tr.changes.mapPos(value.to, -1) };
	},
});

class CardMarker implements LayerMarker {
	constructor(
		readonly left: number,
		readonly top: number,
		readonly width: number,
		readonly el: HTMLElement,
	) {}

	eq(other: LayerMarker): boolean {
		return other instanceof CardMarker && other.el === this.el && other.left === this.left && other.top === this.top && other.width === this.width;
	}

	draw(): HTMLElement {
		this.place();
		return this.el;
	}

	// Same card, new position: move it rather than redraw (keeps text selection, focus and open sections).
	update(_dom: HTMLElement, prev: LayerMarker): boolean {
		if (!(prev instanceof CardMarker) || prev.el !== this.el) return false;
		this.place();
		return true;
	}

	private place() {
		this.el.style.left = `${this.left}px`;
		this.el.style.top = `${this.top}px`;
		this.el.style.width = `${this.width}px`;
	}
}

const cardLayer = layer({
	above: true,
	class: "np-card-layer",
	update: (u) =>
		u.docChanged ||
		u.geometryChanged ||
		u.viewportChanged ||
		u.startState.field(cardField) !== u.state.field(cardField),
	markers(view) {
		const state = view.state.field(cardField);
		if (!state || state.hidden) return [];
		const end = view.coordsAtPos(state.to, -1);
		if (!end) return [];
		// Layer coordinates are relative to the scrolled document origin, as for CodeMirror's own markers.
		const scroller = view.scrollDOM.getBoundingClientRect();
		const originLeft = scroller.left - view.scrollDOM.scrollLeft * view.scaleX;
		const originTop = scroller.top - view.scrollDOM.scrollTop * view.scaleY;
		const content = view.contentDOM.getBoundingClientRect();
		const cs = getComputedStyle(view.contentDOM);
		const padLeft = parseFloat(cs.paddingLeft) || 0;
		const padRight = parseFloat(cs.paddingRight) || 0;
		return [
			new CardMarker(content.left + padLeft - originLeft, end.bottom - originTop + 8, content.width - padLeft - padRight, state.el),
		];
	},
});

const lockField = StateField.define<boolean>({
	create: () => false,
	update(locked, tr) {
		for (const e of tr.effects) if (e.is(setLock)) locked = e.value;
		return locked;
	},
});

// While a rewrite is animating, drop user edits (typing, paste, undo...) so
// our position bookkeeping stays valid. Our own transactions carry no userEvent.
const lockFilter = EditorState.transactionFilter.of((tr) =>
	tr.docChanged && tr.startState.field(lockField, false) && tr.annotation(Transaction.userEvent) !== undefined
		? []
		: tr,
);

interface Controller {
	skip: boolean;
	wakers: Set<() => void>;
}
const controllers = new WeakMap<EditorView, Controller>();

const skipOnEscape = EditorView.domEventHandlers({
	keydown(event, view) {
		const ctl = controllers.get(view);
		if (!ctl || event.key !== "Escape") return false;
		skipAnimation(view);
		event.preventDefault();
		return true;
	},
});

export const proofreaderExtension: Extension = [decoField, cardField, cardLayer, lockField, lockFilter, skipOnEscape];

export function isAnimating(view: EditorView): boolean {
	return controllers.has(view);
}

/** Jump to the finished state of a running rewrite. */
export function skipAnimation(view: EditorView) {
	const ctl = controllers.get(view);
	if (!ctl) return;
	ctl.skip = true;
	for (const w of ctl.wakers) w();
}

export function markPending(view: EditorView, from: number, to: number) {
	view.dispatch({ effects: addDecos.of([{ from, to, group: "pending", cls: "np-pending" }]) });
}

export function clearPending(view: EditorView) {
	view.dispatch({ effects: clearGroup.of("pending") });
}

/** Shows `el` as the card under [from, to), replacing the note's previous card. */
export function showCard(view: EditorView, from: number, to: number, el: HTMLElement) {
	view.dispatch({ effects: setCard.of({ from, to, el, hidden: false }) });
}

export const cardState = (view: EditorView): CardState | null => view.state.field(cardField, false) ?? null;

/** Closes the card but remembers it, or brings it back. */
export function setCardHidden(view: EditorView, hidden: boolean) {
	const state = cardState(view);
	if (!state || state.hidden === hidden) return;
	try {
		view.dispatch({ effects: setCard.of({ ...state, hidden }) });
	} catch {
		// Editor closed.
	}
}

export interface ClaimMark {
	from: number;
	to: number;
	/** The claim's number in the card, from 1. */
	claim: number;
	status: string;
}

/** Underlines claims in the passage, replacing earlier marks. */
export function markClaims(view: EditorView, marks: ClaimMark[]) {
	try {
		const decos = marks.map((m): DecoSpec => ({ from: m.from, to: m.to, group: "claim", cls: `np-claim is-${m.status}`, claim: m.claim }));
		view.dispatch({ effects: [clearGroup.of("claim"), addDecos.of(decos)] });
	} catch {
		// Editor closed.
	}
}

/** "Checked, nothing to change": a brief light-blue flash over the passage. */
export function flashChecked(view: EditorView, from: number, to: number, params: AnimationParams) {
	if (params.flashMs <= 0) return;
	view.dispatch({ effects: addDecos.of([{ from, to, group: "flash", cls: "np-flash", style: `--np-flash:${params.flashMs}ms` }]) });
	window.setTimeout(() => {
		try {
			view.dispatch({ effects: clearGroup.of("flash") });
		} catch {
			// Editor closed.
		}
	}, params.flashMs);
}

/** Rendered width of a run of glyphs, or null when it wraps onto more than one line. */
function spanWidth(glyphs: Glyph[]): number | null {
	const first = glyphs[0];
	const last = glyphs[glyphs.length - 1];
	if (!first || first.top !== last.top) return null;
	return last.left + last.width - first.left;
}

function sleep(ms: number, ctl: Controller): Promise<void> {
	if (ctl.skip || ms <= 0) return Promise.resolve();
	return new Promise((resolve) => {
		const timer = window.setTimeout(done, ms);
		function done() {
			window.clearTimeout(timer);
			ctl.wakers.delete(done);
			resolve();
		}
		ctl.wakers.add(done);
	});
}

/**
 * Replace `original` (starting at `from`) with `revised`. Each changed span
 * dissolves into particles while its replacement gathers out of them; the
 * whole thing lands in history as a single undoable edit.
 */
export async function animateRevision(
	view: EditorView,
	from: number,
	original: string,
	revised: string,
	hunks: Hunk[],
	params: AnimationParams,
	animate: boolean,
	/** What undo should restore; defaults to `original`. The demo passes "" so one undo removes its sample. */
	base: string = original,
): Promise<void> {
	const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
	const ctl: Controller = { skip: !animate || reduceMotion, wakers: new Set() };
	controllers.set(view, ctl);
	const noHistory = Transaction.addToHistory.of(false);
	// Length of the region being rewritten as swaps land, so the end is always known.
	let regionLen = original.length;
	const particles = ctl.skip ? null : new ParticleLayer(params);

	// Each phase (dissolve, gather) lasts L; the gather starts overlap*L into the dissolve.
	const phase = params.durationMs / (2 - params.overlap);
	const gatherAt = phase * (1 - params.overlap);

	// Absolute start offsets of every animated span in the original text: each changed
	// hunk, or the whole passage as one span.
	const changes: Array<{ id: number; hunk: Extract<Hunk, { type: "change" }>; at: number }> = [];
	if (params.scope === "passage") {
		changes.push({ id: 0, hunk: { type: "change", del: original, ins: revised }, at: 0 });
	} else {
		let pos = 0;
		for (const h of hunks) {
			if (h.type === "change") changes.push({ id: changes.length, hunk: h, at: pos });
			pos += h.type === "keep" ? h.text.length : h.del.length;
		}
	}
	// Swaps happen in document order (stagger >= 0), so a running shift is enough
	// to map original offsets to current positions.
	let shift = 0;

	const shiftMs = params.scope === "passage" ? 0 : Math.min(params.shiftMs, gatherAt);

	const runHunk = async ({ id, hunk, at }: (typeof changes)[number]) => {
		await sleep(id * params.staggerMs, ctl);
		if (ctl.skip || !particles) return;
		let oldWidth = 0;
		let font = "";
		if (hunk.del) {
			const s = from + at + shift;
			const glyphs = measureGlyphs(view, s, s + hunk.del.length);
			view.dispatch({ effects: addDecos.of([{ from: s, to: s + hunk.del.length, group: "hidden", cls: "np-hidden", hid: id }]) });
			particles.dissolve(glyphs, phase);
			font = glyphs[0]?.font ?? "";
			oldWidth = spanWidth(glyphs) ?? textWidth(hunk.del, font);
		}
		const singleLine = !hunk.del.includes("\n") && !hunk.ins.includes("\n");

		await sleep(gatherAt - shiftMs, ctl);
		if (ctl.skip) return;
		// Swap the text now, still hidden. Earlier hunks may have shifted it while we waited.
		const start = from + at + shift;
		view.dispatch({
			changes: { from: start, to: start + hunk.del.length, insert: hunk.ins },
			effects: [
				unhide.of(id),
				...(hunk.ins ? [addDecos.of([{ from: start, to: start + hunk.ins.length, group: "hidden", cls: "np-hidden", hid: id }])] : []),
			],
			annotations: noHistory,
		});
		shift += hunk.ins.length - hunk.del.length;
		regionLen += hunk.ins.length - hunk.del.length;
		let newGlyphs = hunk.ins ? measureGlyphs(view, start, start + hunk.ins.length) : [];

		if (singleLine && shiftMs > 0) {
			// Nothing has painted yet, so cover the new text with a box the old width and
			// ease it to the new text's real rendered width; the neighbours slide along.
			if (!font) font = newGlyphs[0]?.font ?? "";
			const newWidth = hunk.ins ? (spanWidth(newGlyphs) ?? textWidth(hunk.ins, font)) : 0;
			const gap = { hid: id, from: start, to: start + hunk.ins.length, shiftMs };
			view.dispatch({ effects: setGap.of({ ...gap, width: oldWidth }) });
			// Flush layout so the second width lands as a CSS transition, not a jump.
			// (A frame wait would do, but rAF stalls when the window is hidden.)
			void view.contentDOM.getBoundingClientRect();
			view.dispatch({ effects: setGap.of({ ...gap, width: newWidth }) });
			await sleep(shiftMs, ctl);
			if (ctl.skip) return;
			view.dispatch({ effects: clearGap.of(id) });
			if (hunk.ins) newGlyphs = measureGlyphs(view, start, start + hunk.ins.length);
		} else {
			await sleep(shiftMs, ctl);
			if (ctl.skip) return;
		}

		if (hunk.ins) {
			particles.gather(newGlyphs, phase);
			// Reveal the text while the particles are still (nearly) in place, then let them fade.
			const handoff = Math.min(0.9, Math.max(0, params.handoff));
			await sleep(phase * (1 - handoff), ctl);
			if (ctl.skip) return;
			view.dispatch({ effects: unhide.of(id) });
			await sleep(phase * handoff, ctl);
			if (ctl.skip) return;
		}
	};

	try {
		view.dispatch({ effects: setLock.of(true) });
		await Promise.all(changes.map(runHunk));
	} finally {
		controllers.delete(view);
		particles?.destroy();
		// Rewind the animated region to the original (outside history), then apply
		// the real edit once, so Ctrl+Z restores the passage in one step. Both
		// dispatches happen before the next paint, so nothing flickers. This also
		// completes the edit when the animation was skipped or interrupted.
		try {
			view.dispatch({
				changes: { from, to: from + regionLen, insert: base },
				effects: [setLock.of(false), clearGroup.of("hidden"), clearGroup.of("gap")],
				annotations: noHistory,
			});
			const marks: DecoSpec[] = [];
			const temporary = (params.mark === "underlay" || params.mark === "bold") && params.holdMs > 0;
			let p = from;
			for (const h of hunks) {
				const len = h.type === "keep" ? h.text.length : h.ins.length;
				if (h.type === "change" && len > 0 && temporary) {
					const cls = params.mark === "bold" ? "np-changed-bold" : "np-changed";
					marks.push({ from: p, to: p + len, group: "changed", cls, style: `--np-hold:${params.holdMs}ms` });
				}
				p += len;
			}
			view.dispatch({
				changes: { from, to: from + base.length, insert: revised },
				effects: addDecos.of(marks),
				userEvent: "input.proofread",
			});
			if (marks.length) {
				window.setTimeout(() => {
					try {
						view.dispatch({ effects: clearGroup.of("changed") });
					} catch {
						// The editor was closed in the meantime.
					}
				}, params.holdMs + 100);
			}
		} catch (e) {
			console.error("[veritas-howler] failed to finalize revision", e);
		}
	}
}

// Finding a figure or table that a source is cited for, by its label or caption.

import type { Source } from "../prompt";
import { canonical, withClosing } from "./match";
import { Box, boundsOf, drawRegion, locateInPdf, PdfSpot, Quad } from "./pdf";
import type { PdfRun, SourceDoc } from "./source";

/** A line of text on a page, in PDF units (y grows upwards). */
interface Line {
	text: string;
	left: number;
	right: number;
	bottom: number;
	top: number;
}

const LABEL = /\b(extended data fig(?:ure)?|supplementary fig(?:ure)?|fig(?:ure)?|table|scheme)\.?\s*(S?\d+[a-z]?)/i;

/** "Fig. 3a" and "Figure 3" name the same figure. */
function labelKey(text: string): string {
	const m = text.match(LABEL);
	return m ? `${m[1].toLowerCase().replace(/fig(ure)?$/, "fig")} ${m[2].toLowerCase().replace(/[a-z]$/, "")}` : "";
}

export interface Figure {
	el: HTMLElement;
	/** The quote is inside the picture, marked. */
	showsQuote: boolean;
	/** What is marked in the picture, for the highlighted PDF. */
	spot?: PdfSpot;
	/** The caption, for pictures that can't be marked themselves. */
	caption?: string;
}

/** The figure as an image or canvas, or null when it can't be found. */
export async function loadFigure(doc: SourceDoc, source: Source, spots: PdfSpot[] = []): Promise<Figure | null> {
	if (!source.figure.trim()) return null;
	return doc.kind === "pdf" ? pdfFigure(doc, source, spots) : webFigure(doc, source.figure);
}

function webFigure(doc: SourceDoc, label: string): Figure | null {
	const key = labelKey(label);
	const words = canonical(label).text;
	const figure = doc.figures?.find((f) => (key ? labelKey(f.caption.slice(0, 60)) === key : words.length > 7 && canonical(f.caption).text.includes(words)));
	if (!figure) return null;
	return { el: createEl("img", { attr: { src: figure.src, alt: figure.caption.slice(0, 300), referrerpolicy: "no-referrer" } }), showsQuote: false, caption: figure.caption };
}

async function pdfFigure(doc: SourceDoc, source: Source, spots: PdfSpot[]): Promise<Figure | null> {
	const key = labelKey(source.figure);
	if (!key) return null;
	for (let i = 0; i < doc.pages.length; i++) {
		const lines = linesOf(doc.pdf!.runs[i]);
		// The caption starts its line with the label; elsewhere the label is just a mention.
		const at = lines.findIndex((l) => labelKey(l.text.slice(0, 40)) === key && /^\W*(extended|supplementary|fig|table|scheme)/i.test(l.text) && /^[^a-z]*\S+(?:\s+\S+){0,3}?\s*S?\d+[a-z]?\s*(?:[.:|—–-]|\p{Lu}|$)/iu.test(l.text));
		if (at < 0) continue;
		const { height } = (await doc.pdf!.page(i + 1)).getViewport({ scale: 1 });
		const box = regionAround(lines, at, key.startsWith("table"), height);
		if (!box) continue;
		const quads = spots.filter((s) => s.page === i + 1).flatMap((s) => s.quads);
		const inside = quads.filter((q) => q[4] >= box.left && q[2] <= box.right && q[5] >= box.top && q[1] <= box.bottom);
		// Leave out what the quote already covers, so the saved PDF isn't marked twice in one place.
		const covered = (q: Quad) => inside.some((c) => Math.abs(c[5] - q[5]) < 3 && c[4] <= q[4] + 2 && c[2] >= q[2] - 6);
		const marks = [...inside, ...markInside(doc, i, box, source, lines[at].text).filter((q) => !covered(q))];
		return { el: await drawRegion(doc, i + 1, box, marks), showsQuote: quads.length > 0 && inside.length === quads.length, spot: { page: i + 1, quads: marks } };
	}
	return null;
}

/**
 * What to mark in a figure: the words and numbers the model pointed to. Failing that, the
 * quote's numbers; failing that too, the caption's label, so it's clear what was looked up.
 */
function markInside(doc: SourceDoc, page: number, box: Box, source: Source, caption: string): Quad[] {
	const numbers = source.quote.match(/\d+(?:[.,]\d+)+|\d{2,}/g) ?? [];
	for (const wanted of [source.figureText, numbers, [caption.match(LABEL)?.[0] ?? ""]]) {
		const quads = findTogether(doc, page, box, wanted);
		if (quads.length) return quads;
	}
	return [];
}

/** Finds each text inside `box`. A value can occur many times in a table, so the row where most of them meet wins. */
function findTogether(doc: SourceDoc, page: number, box: Box, wanted: string[]): Quad[] {
	const text = canonical(doc.pages[page]);
	const offset = doc.pages.slice(0, page).reduce((n, p) => n + p.length + 1, 0);
	const found = wanted.map((w) => {
		const want = canonical(w).text;
		const places: Quad[][] = [];
		for (let i = want ? text.text.indexOf(want) : -1; i >= 0; i = text.text.indexOf(want, i + 1)) {
			// "8.4" inside "28.4" is another number.
			const before = text.text[i - 1] ?? "";
			const after = text.text[i + want.length] ?? "";
			const touches = text.at[i] - (text.at[i - 1] ?? -9) === 1 && /[\d.]/.test(before) && /\d/.test(want[0]);
			const runsOn = (text.at[i + want.length] ?? 1e9) - text.at[i + want.length - 1] === 1 && /[\d.]/.test(after) && /\d$/.test(want);
			if (touches || runsOn) continue;
			const quads = locateInPdf(doc, offset + text.at[i], offset + withClosing(doc.pages[page], text.at[i + want.length - 1] + 1, w)).flatMap((s) => s.quads);
			if (quads.length && quads.every((q) => q[4] >= box.left - 2 && q[2] <= box.right + 2 && q[5] >= box.top - 2 && q[1] <= box.bottom + 2)) places.push(quads);
		}
		return places;
	});
	const heights = found.flat().map((quads) => quads[0][5]);
	const near = (y: number) => found.filter((places) => places.some((q) => Math.abs(q[0][5] - y) < 4)).length;
	const row = heights.reduce((best, y) => (near(y) > near(best) ? y : best), heights[0] ?? 0);
	return found.flatMap((places) => (places.length ? places.reduce((best, q) => (Math.abs(q[0][5] - row) < Math.abs(best[0][5] - row) ? q : best)) : []));
}

function linesOf(runs: PdfRun[]): Line[] {
	const lines: Line[] = [];
	for (const r of runs) {
		if (!r.str.trim() || Math.abs(r.transform[1]) > 0.01) continue;
		const [x, y] = [r.transform[4], r.transform[5]];
		const height = r.height || Math.abs(r.transform[3]);
		const line = lines.find((l) => Math.abs(l.bottom - y) < height * 0.4 && x - l.right < height * 1.6 && x >= l.left - 1);
		if (line) {
			line.text += (x - line.right > height * 0.15 ? " " : "") + r.str;
			line.right = Math.max(line.right, x + r.width);
			line.top = Math.max(line.top, y + height);
		} else lines.push({ text: r.str, left: x, right: x + r.width, bottom: y, top: y + height });
	}
	return lines.sort((a, b) => b.bottom - a.bottom);
}

/** Left and right edge of what belongs to the caption: the page without the text columns beside it. */
function columnsOf(lines: Line[], caption: Line): [number, number] {
	const page = boundsOf(lines.flatMap((l) => [[l.left, l.bottom], [l.right, l.top]]));
	let { left, right } = { left: page.left, right: page.right };
	const near = lines.filter((l) => Math.abs(l.bottom - caption.bottom) < 330);
	// A text column: many lines of real words that start (or end) at the same place.
	const isColumn = (side: Line[], edge: (l: Line) => number) => {
		const text = side.filter((l) => (l.text.match(/\p{L}{2,}/gu)?.length ?? 0) >= 3);
		return text.some((l) => text.filter((o) => Math.abs(edge(o) - edge(l)) < 3).length >= 7);
	};
	const after = near.filter((l) => l.left > caption.right + 4).sort((a, b) => a.left - b.left);
	for (const l of after) {
		const beyond = near.filter((o) => o.left >= l.left - 3);
		// Nothing may cross the gap, or it isn't one.
		if (near.some((o) => o.left < l.left - 3 && o.right > l.left - 3)) continue;
		if (isColumn(beyond, (o) => o.left) && beyond.every((o) => o.right - o.left < page.right - l.left + 6)) {
			right = l.left - 9;
			break;
		}
	}
	const before = near.filter((l) => l.right < caption.left - 4).sort((a, b) => b.right - a.right);
	for (const l of before) {
		if (near.some((o) => o.right > l.right + 3 && o.left < l.right + 3)) continue;
		if (isColumn(near.filter((o) => o.right <= l.right + 3), (o) => o.left)) {
			left = l.right + 9;
			break;
		}
	}
	return [left, right];
}

/** The caption and the drawing next to it: everything up to the nearest running text. */
function regionAround(lines: Line[], at: number, captionOnTop: boolean, pageHeight: number): Box | null {
	const caption = lines[at];
	const [left, right] = columnsOf(lines, caption);
	const width = right - left;
	const column = lines.filter((l) => l.left >= left - 6 && l.right <= right + 6);

	let end = caption.bottom;
	for (const l of column.filter((l) => l.bottom < caption.bottom)) {
		if (end - l.top > (caption.top - caption.bottom) * 0.9 || caption.top - l.bottom > 110) break;
		end = l.bottom;
	}
	// Running text: a line that fills the column with real words. Axis labels and table cells don't.
	const running = column.filter((l) => l !== caption && l.right - l.left > width * 0.72 && (l.text.match(/\p{L}{3,}/gu)?.length ?? 0) >= 6 && !/^\W*(fig|table)/i.test(l.text));
	const above = Math.min(pageHeight - 30, ...running.filter((l) => l.bottom > caption.top + 4).map((l) => l.bottom));
	const below = Math.max(30, ...running.filter((l) => l.top < end - 4).map((l) => l.top));
	const roomAbove = above - caption.top;
	const roomBelow = end - below;
	const useBelow = captionOnTop ? roomBelow > 40 : roomAbove < 50 && roomBelow > 50;
	// Room around the caption, but none towards the running text, so no part of it shows.
	const box = useBelow ? { top: below + 5, bottom: caption.top + 5 } : { top: end - 5, bottom: above - 5 };
	return box.bottom - box.top < 45 ? null : { left: left - 6, right: right + 6, ...box };
}

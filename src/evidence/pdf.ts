// Where a quote sits in a PDF: a picture of that spot with a yellow marker over it, and a copy
// of the PDF with the quote highlighted.

import { PDFArray, PDFDocument, PDFHexString, PDFName, PDFNumber } from "pdf-lib";
import type { PdfRun, SourceDoc } from "./source";

/** Corners in PDF units: top left, top right, bottom left, bottom right (the order /QuadPoints uses). */
export type Quad = [number, number, number, number, number, number, number, number];

export interface PdfSpot {
	/** From 1. */
	page: number;
	quads: Quad[];
}

export const MARKER: [number, number, number] = [255, 221, 51];

/** The boxes covering [start, end) of the document's full text, page by page. */
export function locateInPdf(doc: SourceDoc, start: number, end: number): PdfSpot[] {
	const spots: PdfSpot[] = [];
	let offset = 0;
	doc.pages.forEach((text, i) => {
		const from = start - offset;
		const to = end - offset;
		offset += text.length + 1;
		if (to <= 0 || from >= text.length) return;
		const quads = doc.pdf!.runs[i].filter((r) => r.at < to && r.at + r.str.length > from && r.str.trim()).map((r) => quadOf(r, from - r.at, to - r.at));
		if (quads.length) spots.push({ page: i + 1, quads: joinLines(quads) });
	});
	return spots;
}

let ruler: CanvasRenderingContext2D | null = null;

/** The box over characters [from, to) of a run. PDFs only give the run's width, so letters are measured in proportion. */
function quadOf(run: PdfRun, from: number, to: number): Quad {
	ruler ??= createEl("canvas").getContext("2d")!;
	ruler.font = "20px serif";
	const total = ruler.measureText(run.str).width || 1;
	const share = (n: number) => (n <= 0 ? 0 : n >= run.str.length ? 1 : ruler!.measureText(run.str.slice(0, n)).width / total);
	const [a, b, c, d, x, y] = run.transform;
	const along = Math.hypot(a, b) || 1;
	const up = Math.hypot(c, d) || 1;
	const height = run.height || up;
	// Unit vectors along the baseline and up from it, so rotated text works too.
	const [ux, uy, vx, vy] = [a / along, b / along, c / up, d / up];
	const point = (s: number, h: number): [number, number] => [x + ux * run.width * s + vx * height * h, y + uy * run.width * s + vy * height * h];
	const [l, r] = [share(from), share(to)];
	return [...point(l, 0.86), ...point(r, 0.86), ...point(l, -0.24), ...point(r, -0.24)];
}

/** Joins neighbouring boxes on a line into one, so the marker is one stroke. */
function joinLines(quads: Quad[]): Quad[] {
	const out: Quad[] = [];
	for (const q of quads) {
		const last = out[out.length - 1];
		const height = q[1] - q[5];
		const level = last && q[1] === q[3] && last[1] === last[3];
		if (level && Math.abs(last[5] - q[5]) < height * 0.45 && q[0] - last[2] < height * 1.5 && q[0] >= last[0]) {
			const top = Math.max(last[1], q[1]);
			const bottom = Math.min(last[5], q[5]);
			out[out.length - 1] = [last[0], top, Math.max(last[2], q[2]), top, last[0], bottom, Math.max(last[2], q[2]), bottom];
		} else out.push(q);
	}
	return out;
}

export const boundsOf = (points: number[][]) => ({
	left: Math.min(...points.map((p) => p[0])),
	right: Math.max(...points.map((p) => p[0])),
	top: Math.min(...points.map((p) => p[1])),
	bottom: Math.max(...points.map((p) => p[1])),
});

export type Box = ReturnType<typeof boundsOf>;

/** Left and right edge of the text column the quote is in, so the picture doesn't cut words in half. */
function columnAround(quote: Box, lines: Box[]): [number, number] {
	let { left, right } = quote;
	// Word spacing on a line stays below this; the gutter between two columns doesn't.
	const gap = (quote.bottom - quote.top) * 0.8;
	for (let grew = true; grew; ) {
		grew = false;
		for (const l of lines) {
			if (l.right < left - Math.min(gap, 24) || l.left > right + Math.min(gap, 24) || (l.left >= left && l.right <= right)) continue;
			left = Math.min(left, l.left);
			right = Math.max(right, l.right);
			grew = true;
		}
	}
	return [left, right];
}

/** Renders a page and draws the marker over `quads`. */
async function drawPage(doc: SourceDoc, n: number, quads: Quad[]) {
	const page = await doc.pdf!.page(n);
	const viewport = page.getViewport({ scale: 2.4 });
	const sheet = createEl("canvas");
	sheet.width = Math.ceil(viewport.width);
	sheet.height = Math.ceil(viewport.height);
	const ctx = sheet.getContext("2d")!;
	await page.render({ canvasContext: ctx, viewport }).promise;

	ctx.globalCompositeOperation = "multiply";
	ctx.fillStyle = `rgb(${MARKER.join()})`;
	const corners = quads.map((q) => [0, 2, 6, 4].map((i) => viewport.convertToViewportPoint(q[i], q[i + 1])));
	// One path for all of them, so marks that overlap don't darken each other.
	ctx.beginPath();
	for (const c of corners) c.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
	ctx.fill();
	return { sheet, viewport, corners };
}

function cut(sheet: HTMLCanvasElement, box: Box): HTMLCanvasElement {
	const left = Math.max(0, box.left);
	const top = Math.max(0, box.top);
	const width = Math.min(sheet.width, box.right) - left;
	const height = Math.min(sheet.height, box.bottom) - top;
	const crop = createEl("canvas");
	crop.width = Math.max(1, Math.round(width));
	crop.height = Math.max(1, Math.round(height));
	crop.getContext("2d")!.drawImage(sheet, left, top, width, height, 0, 0, crop.width, crop.height);
	return crop;
}

/** A quote can run on at the top of the next column; the picture shows the part with more of it. */
function largestPart(corners: Array<Array<[number, number]>>): Array<Array<[number, number]>> {
	const parts: Array<Array<Array<[number, number]>>> = [];
	for (const c of corners) {
		const last = parts[parts.length - 1]?.slice(-1)[0];
		// Reading goes down the page, so a jump up starts another column.
		if (last && c[0][1] > last[0][1] - 20) parts[parts.length - 1].push(c);
		else parts.push([c]);
	}
	const length = (part: Array<Array<[number, number]>>) => part.reduce((n, c) => n + c[1][0] - c[0][0], 0);
	return parts.reduce((a, b) => (length(b) > length(a) ? b : a));
}

/** A picture of the lines around the quote, with the marker drawn over it. */
export async function drawSpot(doc: SourceDoc, spot: PdfSpot): Promise<HTMLCanvasElement> {
	const { sheet, viewport, corners } = await drawPage(doc, spot.page, spot.quads);
	const box = boundsOf(largestPart(corners).flat());
	const top = box.top - 62;
	const bottom = Math.min(box.bottom, box.top + 260) + 62;
	const lines = doc.pdf!.runs[spot.page - 1]
		// Leaves out text set sideways, such as arXiv's stamp in the margin.
		.filter((r) => r.str.trim() && Math.abs(r.transform[1]) < 0.01)
		.map((r) => boundsOf([viewport.convertToViewportPoint(r.transform[4], r.transform[5]), viewport.convertToViewportPoint(r.transform[4] + r.width, r.transform[5] + r.height)]));
	const [left, right] = columnAround(box, lines.filter((l) => l.top < bottom && l.bottom > top));
	return cut(sheet, { left: left - 22, right: right + 22, top, bottom });
}

/** A picture of part of a page, given in PDF units (there `bottom` is the larger y, as y grows upwards). */
export async function drawRegion(doc: SourceDoc, page: number, region: Box, quads: Quad[]): Promise<HTMLCanvasElement> {
	const { sheet, viewport } = await drawPage(doc, page, quads);
	return cut(sheet, boundsOf([viewport.convertToViewportPoint(region.left, region.top), viewport.convertToViewportPoint(region.right, region.bottom)]));
}

/** Adds standard yellow highlights, which every PDF reader shows and can remove, with a note saying what they back up. */
export async function highlightPdf(data: ArrayBuffer, spots: PdfSpot[], note: string): Promise<ArrayBuffer> {
	const pdf = await PDFDocument.load(data, { updateMetadata: false });
	const { context } = pdf;
	const color = MARKER.map((c) => c / 255);
	for (const spot of spots) {
		const page = pdf.getPage(spot.page - 1);
		const box = boundsOf(spot.quads.flatMap((q) => [0, 2, 4, 6].map((i) => [q[i], q[i + 1]])));
		const rect = [box.left, box.top, box.right, box.bottom];
		const paint = spot.quads.map((q) => `${q[0]} ${q[1]} m ${q[2]} ${q[3]} l ${q[6]} ${q[7]} l ${q[4]} ${q[5]} l h f`).join("\n");
		const appearance = context.stream(`/M gs ${color.join(" ")} rg\n${paint}`, {
			Type: "XObject",
			Subtype: "Form",
			BBox: rect,
			Resources: { ExtGState: { M: { Type: "ExtGState", BM: "Multiply" } } },
			Group: { S: "Transparency", Type: "Group" },
		});
		const annotation = context.obj({
			Type: "Annot",
			Subtype: "Highlight",
			Rect: rect,
			QuadPoints: spot.quads.flat(),
			C: color,
			F: 4,
			AP: { N: context.register(appearance) },
		});
		annotation.set(PDFName.of("Contents"), PDFHexString.fromText(note));
		annotation.set(PDFName.of("T"), PDFHexString.fromText("Veritas Howler"));
		annotation.set(PDFName.of("CA"), PDFNumber.of(1));
		const existing = page.node.lookupMaybe(PDFName.of("Annots"), PDFArray);
		if (existing) existing.push(context.register(annotation));
		else page.node.set(PDFName.of("Annots"), context.obj([context.register(annotation)]));
	}
	const bytes = await pdf.save();
	return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

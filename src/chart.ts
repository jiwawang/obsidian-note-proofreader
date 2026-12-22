// Charts the plugin draws itself from numbers the model copied out of a source. The model never
// supplies markup, and each number is looked for on the page it is said to come from.

import { canonical } from "./evidence/match";
import { t } from "./i18n";
import type { Chart, ChartPoint } from "./prompt";

/** How a number may be written on a page: plain, with thousands separators, or with trailing zeros. */
export function numberOnPage(text: string, n: number): boolean {
	const plain = String(Math.abs(n));
	const [whole, decimals = ""] = plain.split(".");
	const grouped = whole.replace(/\B(?=(\d{3})+$)/g, "[,\\s  ']?");
	const body = decimals ? `${whole === "0" ? "0?" : grouped}\\.${decimals}0*` : `${grouped}(?:\\.0+)?`;
	return new RegExp(`(?:^|[^\\d.,])${body}(?![\\d]|[.,]\\d)`).test(text);
}

const isNumber = (x: string) => /^-?\d+(?:\.\d+)?$/.test(x.trim());
const short = (n: number) => (Math.abs(n) >= 10_000 ? n.toLocaleString(undefined, { notation: "compact", maximumFractionDigits: 1 }) : n.toLocaleString(undefined, { maximumFractionDigits: 3 }));

/** Round axis steps covering [min, max]. */
function ticks(min: number, max: number, count: number): number[] {
	const span = max - min || Math.abs(max) || 1;
	const raw = span / count;
	const size = 10 ** Math.floor(Math.log10(raw));
	const step = [1, 2, 2.5, 5, 10].map((m) => m * size).find((s) => s >= raw) ?? size * 10;
	const out: number[] = [];
	for (let i = Math.floor(min / step + 1e-9); i * step < max + step * (1 - 1e-9); i++) out.push(Number((i * step).toPrecision(12)));
	return out;
}

interface Row {
	series: number;
	point: ChartPoint;
	found: boolean;
}

/** Draws the chart into `parent` and keeps it fitted to the width available. */
export function drawChart(parent: HTMLElement, chart: Chart, page: string) {
	const rows: Row[] = chart.series.flatMap((s, series) => s.points.map((point) => ({ series, point, found: numberOnPage(page, point.y) })));
	const missing = rows.filter((r) => !r.found).length;
	const box = parent.createDiv({ cls: "np-chart" });
	const title = box.createDiv({ cls: "np-chart-title", text: chart.title });
	// Line charts carry the unit on their axis; bars have no axis to put it on.
	if (chart.kind === "bar" && chart.yLabel) title.createSpan({ text: chart.yLabel });
	if (chart.series.length > 1) {
		const legend = box.createDiv({ cls: "np-legend" });
		chart.series.forEach((s, i) => legend.createSpan({ cls: `np-series-${i + 1}`, text: s.name }));
	}
	const plot = box.createDiv({ cls: "np-plot" });
	const tip = plot.createDiv({ cls: "np-chart-tip" });
	const show = (r: Row | null, x = 0, y = 0) => {
		tip.toggleClass("is-shown", !!r);
		if (!r) return;
		tip.empty();
		tip.createEl("strong").createEl(r.found ? "mark" : "span", { text: short(r.point.y) });
		tip.createSpan({ text: [chart.series.length > 1 ? chart.series[r.series].name : "", r.point.x].filter(Boolean).join(", ") });
		if (!r.found) tip.createSpan({ text: t().numberMissing });
		tip.style.left = `${x}px`;
		tip.style.top = `${y}px`;
		tip.toggleClass("is-left", x > plot.clientWidth / 2);
	};
	let drawn = 0;
	const draw = () => {
		const width = Math.floor(plot.clientWidth);
		if (width < 80 || width === drawn) return;
		drawn = width;
		plot.querySelector("svg")?.remove();
		plot.prepend(chart.kind === "bar" ? bars(chart, rows, width, show) : points(chart, rows, width, show));
	};
	// Drawing changes the size being observed, so it waits for the next frame.
	new ResizeObserver(() => window.requestAnimationFrame(draw)).observe(plot);

	const foot = box.createDiv({ cls: "np-chart-foot" });
	foot.createSpan({ cls: missing ? "is-partial" : "is-found", text: missing ? t().numbersPartly(rows.length - missing, rows.length) : t().numbersFound(rows.length) });
	const table = box.createEl("details", { cls: "np-chart-table" });
	table.createEl("summary", { text: t().showNumbers });
	const body = table.createEl("table");
	const head = body.createEl("tr");
	for (const h of [chart.xLabel || " ", ...chart.series.map((s) => s.name || chart.yLabel)]) head.createEl("th", { text: h });
	for (const x of new Set(rows.map((r) => r.point.x))) {
		const tr = body.createEl("tr");
		tr.createEl("td", { text: x });
		chart.series.forEach((_s, i) => {
			const cell = tr.createEl("td");
			for (const r of rows.filter((r) => r.series === i && r.point.x === x)) cell.createEl(r.found ? "mark" : "span", { text: short(r.point.y) + (r.found ? "" : " ?") });
		});
	}
}

type Show = (r: Row | null, x?: number, y?: number) => void;

function canvas(width: number, height: number, label: string) {
	const svg = createSvg("svg", { attr: { width, height, viewBox: `0 0 ${width} ${height}`, role: "img", "aria-label": label } });
	const add = <K extends keyof SVGElementTagNameMap>(tag: K, attr: Record<string, string | number>, text?: string) => {
		const el = svg.createSvg(tag, { attr });
		if (text !== undefined) el.textContent = text;
		return el;
	};
	return { svg, add };
}

const describe = (c: Chart) => `${c.title}. ${c.series.map((s) => `${s.name}: ${s.points.map((p) => `${p.x} ${p.y}`).join(", ")}`).join("; ")}`;

/** Horizontal bars, so names of any length stay readable. */
function bars(chart: Chart, rows: Row[], width: number, show: Show): SVGSVGElement {
	const names = [...new Set(rows.map((r) => r.point.x))];
	const thick = chart.series.length > 1 ? 12 : 16;
	const group = chart.series.length * (thick + 2) + 12;
	const { svg, add } = canvas(width, names.length * group + 4, describe(chart));
	const labelWidth = Math.min(width * 0.36, Math.max(...names.map((n) => n.length * 6.6)) + 12);
	const low = Math.min(0, ...rows.map((r) => r.point.y));
	const high = Math.max(0, ...rows.map((r) => r.point.y));
	const scale = (v: number) => labelWidth + ((v - low) / (high - low || 1)) * (width - labelWidth - 58);
	names.forEach((name, i) => {
		const top = i * group + 6;
		const fits = Math.floor((labelWidth - 10) / 6.4);
		add("text", { x: labelWidth - 10, y: top + (group - 12) / 2, class: "np-axis-name", "text-anchor": "end", "dominant-baseline": "central" }, name.length > fits ? `${name.slice(0, fits - 1)}…` : name);
		for (const r of rows.filter((r) => r.point.x === name)) {
			const y = top + r.series * (thick + 2);
			const [a, b] = [scale(Math.min(0, r.point.y)), scale(Math.max(0, r.point.y))];
			const w = Math.max(1, b - a);
			const c = Math.min(4, w);
			// Rounded at the data end, square on the baseline.
			const d = r.point.y >= 0 ? `M${a} ${y}h${w - c}q${c} 0 ${c} ${c}v${thick - 2 * c}q0 ${c} ${-c} ${c}h${c - w}z` : `M${b} ${y}h${c - w}q${-c} 0 ${-c} ${c}v${thick - 2 * c}q0 ${c} ${c} ${c}h${w - c}z`;
			const bar = add("path", { d, class: `np-mark np-series-${r.series + 1}${r.found ? "" : " is-missing"}` });
			const value = short(r.point.y);
			// The marker again means: this is on the source page.
			if (r.found) add("rect", { x: b + 4, y: y + thick / 2 - 8, width: value.length * 7 + 5, height: 16, rx: 2, class: "np-found-mark" });
			add("text", { x: b + 6, y: y + thick / 2, class: "np-value", "dominant-baseline": "central" }, value);
			bar.addEventListener("pointerenter", () => show(r, Math.min(b, width - 20), y - 4));
			bar.addEventListener("pointerleave", () => show(null));
		}
	});
	add("line", { x1: scale(0), x2: scale(0), y1: 0, y2: names.length * group, class: "np-baseline" });
	return svg;
}

/** Lines, or loose dots for a scatter. */
function points(chart: Chart, rows: Row[], width: number, show: Show): SVGSVGElement {
	const height = 230;
	const { svg, add } = canvas(width, height, describe(chart));
	const numeric = rows.every((r) => isNumber(r.point.x));
	const names = [...new Set(rows.map((r) => r.point.x))];
	const xOf = (r: Row) => (numeric ? Number(r.point.x) : names.indexOf(r.point.x));
	const yTicks = ticks(Math.min(...rows.map((r) => r.point.y)), Math.max(...rows.map((r) => r.point.y)), 4);
	const m = { left: Math.max(...yTicks.map((v) => short(v).length)) * 6.6 + 12, right: 16, top: 24, bottom: chart.xLabel ? 40 : 24 };
	const [x0, x1] = [Math.min(...rows.map(xOf)), Math.max(...rows.map(xOf))];
	const [y0, y1] = [yTicks[0], yTicks[yTicks.length - 1]];
	const sx = (v: number) => m.left + 8 + ((v - x0) / (x1 - x0 || 1)) * (width - m.left - m.right - 8);
	const sy = (v: number) => height - m.bottom - ((v - y0) / (y1 - y0 || 1)) * (height - m.top - m.bottom);
	add("text", { x: 0, y: 11, class: "np-axis-text" }, chart.yLabel);
	for (const v of yTicks) {
		add("line", { x1: m.left, x2: width - m.right, y1: sy(v), y2: sy(v), class: "np-grid" });
		add("text", { x: m.left - 7, y: sy(v), class: "np-axis-text", "text-anchor": "end", "dominant-baseline": "central" }, short(v));
	}
	const room = Math.max(2, Math.floor((width - m.left) / 74));
	const xTicks = numeric ? (names.length <= room ? names.map(Number) : ticks(x0, x1, room - 1).filter((v) => v >= x0 && v <= x1)) : names.map((_n, i) => i).filter((i) => i % Math.ceil(names.length / room) === 0);
	for (const v of xTicks) {
		// Years are numbers too, and don't take a thousands separator.
		add("text", { x: sx(v), y: height - m.bottom + 16, class: "np-axis-text", "text-anchor": "middle" }, numeric ? String(v) : names[v]);
	}
	if (chart.xLabel) add("text", { x: (m.left + width - m.right) / 2, y: height - 5, class: "np-axis-text", "text-anchor": "middle" }, chart.xLabel);
	if (chart.kind === "line") {
		chart.series.forEach((_s, i) => {
			const own = rows.filter((r) => r.series === i).sort((a, b) => xOf(a) - xOf(b));
			add("polyline", { points: own.map((r) => `${sx(xOf(r))},${sy(r.point.y)}`).join(" "), class: `np-line np-series-${i + 1}` });
		});
	}
	for (const r of rows) {
		const [x, y] = [sx(xOf(r)), sy(r.point.y)];
		add("circle", { cx: x, cy: y, r: 4.5, class: `np-dot np-series-${r.series + 1}${r.found ? "" : " is-missing"}` });
		const target = add("circle", { cx: x, cy: y, r: 13, class: "np-target" });
		target.addEventListener("pointerenter", () => show(r, x, y - 12));
		target.addEventListener("pointerleave", () => show(null));
	}
	return svg;
}

/** Whether a chart is worth drawing: enough points, and most of them really on the page. */
export function drawable(chart: Chart, page: string): boolean {
	const all = chart.series.flatMap((s) => s.points);
	return all.length >= 3 && all.filter((p) => numberOnPage(page, p.y)).length >= all.length * 0.75 && !!canonical(chart.title).text;
}

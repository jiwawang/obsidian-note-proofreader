// Reading a source (web page or PDF) as text, for the model and for checking its quotes.

import { loadPdfJs, requestUrl } from "obsidian";
import { t } from "../i18n";

/** One run of text on a PDF page, as pdf.js reports it. `at` is where it starts in the page's text. */
export interface PdfRun {
	str: string;
	transform: number[];
	width: number;
	height: number;
	at: number;
}

export interface PdfPage {
	getViewport(o: { scale: number }): { width: number; height: number; convertToViewportPoint(x: number, y: number): [number, number] };
	render(o: { canvasContext: CanvasRenderingContext2D; viewport: unknown }): { promise: Promise<void> };
	getTextContent(): Promise<{ items: Array<{ str?: string; transform: number[]; width: number; height: number; hasEOL?: boolean }> }>;
}

export interface SourceDoc {
	url: string;
	kind: "web" | "pdf";
	title: string;
	/** Text to read: the main article, or one entry per PDF page. */
	pages: string[];
	/** Everything a quote may come from (a page's text outside the main article too). */
	full: string;
	/** Pictures with captions on a web page. */
	figures?: Array<{ src: string; caption: string }>;
	pdf?: { data: ArrayBuffer; page(n: number): Promise<PdfPage>; runs: PdfRun[][] };
}

const MAX_BYTES = 40 * 1024 * 1024;
const cache = new Map<string, Promise<SourceDoc>>();

/** The address without its fragment (#page=3, #:~:text=…). */
export const bareURL = (url: string) => url.trim().replace(/#.*$/, "");

export function domainOf(url: string): string {
	try {
		return new URL(url).hostname.replace(/^www\./, "");
	} catch {
		return url;
	}
}

/** Only public http(s) sites: the model picks these addresses, so it must not reach the local network. */
export function isPublicURL(url: string): boolean {
	let u: URL;
	try {
		u = new URL(url);
	} catch {
		return false;
	}
	if (!/^https?:$/.test(u.protocol) || u.username || u.password) return false;
	const host = u.hostname.toLowerCase();
	if (host.startsWith("[") || !host.includes(".") || /\.(local|localhost|internal|lan|home|arpa)\.?$/.test(host)) return false;
	const ip = host.match(/^(\d+)\.(\d+)\.\d+\.\d+$/);
	if (!ip) return true;
	const [a, b] = [Number(ip[1]), Number(ip[2])];
	return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168));
}

/** Downloads and reads a source; recent ones are kept, so checking a quote costs no second download. */
export function loadSource(url: string): Promise<SourceDoc> {
	const key = bareURL(url);
	let doc = cache.get(key);
	if (!doc) {
		doc = read(key);
		cache.set(key, doc);
		doc.catch(() => cache.delete(key));
		if (cache.size > 12) cache.delete(cache.keys().next().value!);
	}
	return doc;
}

async function read(url: string): Promise<SourceDoc> {
	if (!isPublicURL(url)) throw new Error(t().sourceBlocked);
	const slow = new Promise<never>((_ok, fail) => window.setTimeout(() => fail(new Error(t().sourceSlow)), 25_000));
	const res = await Promise.race([requestUrl({ url, throw: false }), slow]);
	if (res.status >= 400) throw new Error(`HTTP ${res.status}`);
	const data = res.arrayBuffer;
	if (data.byteLength > MAX_BYTES) throw new Error(t().sourceTooBig);
	const type = Object.entries(res.headers).find(([k]) => k.toLowerCase() === "content-type")?.[1] ?? "";
	const start = new TextDecoder("latin1").decode(data.slice(0, 1024));
	if (start.includes("%PDF-")) return readPdf(url, data);
	if (/^(image|audio|video|font)\//.test(type)) throw new Error(t().sourceNotText);
	const charset = type.match(/charset=["']?([\w-]+)/i)?.[1] ?? start.match(/<meta[^>]+charset=["']?([\w-]+)/i)?.[1] ?? "utf-8";
	let text: string;
	try {
		text = new TextDecoder(charset).decode(data);
	} catch {
		text = new TextDecoder().decode(data);
	}
	return /html|xml/.test(type) || /<html|<!doctype html/i.test(start) ? readHtml(url, text) : { url, kind: "web", title: domainOf(url), pages: [text], full: text };
}

// ---------- web pages ----------

const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "IFRAME", "ANNOTATION", "BUTTON", "SELECT"]);
const BLOCK = /^(ADDRESS|ARTICLE|ASIDE|BLOCKQUOTE|BR|DD|DIV|DL|DT|FIGCAPTION|FIGURE|FOOTER|H[1-6]|HEADER|HR|LI|MAIN|NAV|OL|P|PRE|SECTION|TABLE|TD|TH|TR|UL)$/;

function textOf(root: Element): string {
	let out = "";
	const walk = (node: Node) => {
		if (node.nodeType === Node.TEXT_NODE) out += (node.nodeValue ?? "").replace(/\s+/g, " ");
		if (node.nodeType !== Node.ELEMENT_NODE) return;
		const tag = node.nodeName.toUpperCase();
		if (SKIP.has(tag)) return;
		if (BLOCK.test(tag)) out += "\n";
		node.childNodes.forEach(walk);
		if (BLOCK.test(tag)) out += "\n";
	};
	walk(root);
	return out.replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

function readHtml(url: string, html: string): SourceDoc {
	const doc = new DOMParser().parseFromString(html, "text/html");
	const meta = (name: string) => doc.querySelector(`meta[name="${name}"], meta[property="${name}"]`)?.getAttribute("content")?.trim();
	const full = textOf(doc.body);
	const main = Array.from(doc.querySelectorAll("article, main, [role=main]"), textOf).sort((a, b) => b.length - a.length)[0] ?? "";
	return {
		url,
		kind: "web",
		title: meta("citation_title") || meta("og:title") || doc.title.trim() || domainOf(url),
		pages: [main.length > 600 ? main : full],
		full,
		figures: figuresIn(doc, url),
	};
}

function figuresIn(doc: Document, url: string): Array<{ src: string; caption: string }> {
	return Array.from(doc.querySelectorAll("figure")).flatMap((f) => {
		const caption = f.querySelector("figcaption")?.textContent?.replace(/\s+/g, " ").trim() ?? "";
		const img = f.querySelector("img");
		// Lazy-loaded pages keep the real address in data-src.
		const raw = img?.getAttribute("data-src") || img?.getAttribute("src") || "";
		if (!caption || !raw || raw.startsWith("data:")) return [];
		try {
			const src = new URL(raw, doc.querySelector("base")?.getAttribute("href") ? new URL(doc.querySelector("base")!.getAttribute("href")!, url) : url).href;
			return isPublicURL(src) && src.startsWith("https:") ? [{ src, caption }] : [];
		} catch {
			return [];
		}
	});
}

// ---------- PDFs ----------

async function readPdf(url: string, data: ArrayBuffer): Promise<SourceDoc> {
	type Pdf = { numPages: number; getPage(n: number): Promise<PdfPage>; getMetadata(): Promise<{ info?: { Title?: string } }> };
	const pdfjs = (await loadPdfJs()) as { getDocument(o: unknown): { promise: Promise<Pdf> } };
	// pdf.js takes over the buffer it is given, so it gets a copy.
	const pdf = await pdfjs.getDocument({ data: new Uint8Array(data.slice(0)), isEvalSupported: false }).promise;
	const pages: string[] = [];
	const runs: PdfRun[][] = [];
	for (let n = 1; n <= Math.min(pdf.numPages, 400); n++) {
		const { items } = await (await pdf.getPage(n)).getTextContent();
		let text = "";
		const here: PdfRun[] = [];
		for (const item of items) {
			if (item.str === undefined) continue;
			if (item.str) here.push({ str: item.str, transform: item.transform, width: item.width, height: item.height, at: text.length });
			text += item.str + (item.hasEOL ? "\n" : "");
		}
		pages.push(text);
		runs.push(here);
	}
	if (!pages.some((p) => p.trim())) throw new Error(t().sourceScanned);
	const { info } = await pdf.getMetadata().catch((): { info?: { Title?: string } } => ({}));
	return { url, kind: "pdf", title: info?.Title?.trim() || titleFromRuns(runs[0]) || domainOf(url), pages, full: pages.join("\n"), pdf: { data, page: (n) => pdf.getPage(n), runs } };
}

/** The largest text on the first page, which is nearly always the title. */
function titleFromRuns(runs: PdfRun[]): string {
	const size = (r: PdfRun) => (Math.abs(r.transform[1]) < 0.01 ? Math.abs(r.transform[3]) : 0);
	const words = runs.filter((r) => /\p{L}{2}/u.test(r.str));
	const biggest = Math.max(0, ...words.map(size));
	return words.filter((r) => size(r) > biggest - 0.5).map((r) => r.str.trim()).join(" ").slice(0, 160);
}

// Tools the plugin runs for a model: reading a source, and searching open reference libraries
// (for API providers, which have no web search of their own).

import { requestUrl } from "obsidian";
import type { Progress } from "./engines/types";
import { canonical } from "./evidence/match";
import { loadSource, SourceDoc } from "./evidence/source";
import { t } from "./i18n";

export interface Tool {
	name: string;
	description: string;
	/** JSON Schema. */
	parameters: Record<string, unknown>;
}

const PART = 14_000;

export const READ_SOURCE_TOOL: Tool = {
	name: "read_source",
	description:
		"Opens a web page or PDF and returns its exact text, so you can quote it word for word. Long documents come in parts; pass `find` to jump to the passages that mention some words instead of reading every part.",
	parameters: {
		type: "object",
		properties: {
			url: { type: "string", description: "Full http(s) address." },
			find: { type: "string", description: "Words to look for in the document. Optional." },
			part: { type: "integer", description: "Which part of a long document to return, from 1. Optional." },
		},
		required: ["url"],
	},
};

export const SEARCH_TOOL: Tool = {
	name: "search_references",
	description:
		"Searches Wikipedia, arXiv and Europe PMC (life sciences) at once. Returns titles, addresses and short extracts. Use a few specific keywords, not a sentence. Open a result with read_source before relying on it.",
	parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
};

export async function callTool(name: string, args: Record<string, unknown>, progress: Progress): Promise<{ text: string; failed: boolean }> {
	if (name === READ_SOURCE_TOOL.name && typeof args.url === "string") return readSource(args.url, args, progress);
	if (name === SEARCH_TOOL.name && typeof args.query === "string") return searchReferences(args.query, progress);
	return { text: `Unknown tool or missing argument: ${name}`, failed: true };
}

async function readSource(url: string, args: Record<string, unknown>, progress: Progress) {
	const id = `open:${url}`;
	progress.step({ id, kind: "open", url, state: "active" });
	try {
		const doc = await loadSource(url);
		progress.step({ id, kind: "open", url, text: doc.title, state: "done", detail: doc.kind === "pdf" ? t().stepPdf(doc.pages.length) : "" });
		return { text: excerpt(doc, typeof args.find === "string" ? args.find : "", Number(args.part) || 1), failed: false };
	} catch (e) {
		const reason = e instanceof Error ? e.message : String(e);
		progress.step({ id, kind: "open", url, state: "failed", detail: reason });
		return { text: `Couldn't open this source (${reason}). Try another one.`, failed: true };
	}
}

function excerpt(doc: SourceDoc, find: string, part: number): string {
	const text = doc.kind === "pdf" ? doc.pages.map((p, i) => `[page ${i + 1}]\n${p}`).join("\n\n") : doc.pages[0];
	const head = `Title: ${doc.title}\nAddress: ${doc.url}\n`;
	const words = find.split(/\s+/).map((w) => canonical(w).text).filter((w) => w.length > 1);
	if (words.length) {
		// Score overlapping windows by how many of the words they contain and return the best few in order.
		const size = 1200;
		const windows: Array<{ at: number; score: number }> = [];
		for (let at = 0; at < text.length; at += size / 2) {
			const here = canonical(text.slice(at, at + size)).text;
			const score = words.filter((w) => here.includes(w)).length;
			if (score) windows.push({ at, score });
		}
		const best = windows.sort((a, b) => b.score - a.score || a.at - b.at).slice(0, 6).sort((a, b) => a.at - b.at);
		if (best.length) return `${head}Passages that mention "${find}":\n\n${best.map((w) => `… ${text.slice(w.at, w.at + size)} …`).join("\n\n")}`;
	}
	const parts = Math.max(1, Math.ceil(text.length / PART));
	const n = Math.min(Math.max(1, part), parts);
	return `${head}Part ${n} of ${parts}${words.length ? ` (nothing mentions "${find}")` : ""}:\n\n${text.slice((n - 1) * PART, n * PART)}`;
}

// ---------- reference libraries: open APIs that need no key ----------

interface Hit {
	title: string;
	url: string;
	extract: string;
}

const getText = async (url: string) => {
	const res = await requestUrl({ url, throw: false });
	if (res.status >= 400) throw new Error(`HTTP ${res.status}`);
	return res.text;
};
const plain = (s = "") => s.replace(/<[^>]+>/g, "").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();

async function wikipedia(query: string): Promise<Hit[]> {
	const site = `https://${/[一-鿿]/.test(query) ? "zh" : "en"}.wikipedia.org`;
	type Found = { query?: { search?: Array<{ title: string; snippet: string }> } };
	const found = JSON.parse(await getText(`${site}/w/api.php?action=query&list=search&format=json&srlimit=5&srsearch=${encodeURIComponent(query)}`)) as Found;
	return (found.query?.search ?? []).map((r) => ({ title: `${r.title} (Wikipedia)`, url: `${site}/wiki/${encodeURIComponent(r.title.replace(/ /g, "_"))}`, extract: plain(r.snippet) }));
}

async function arxiv(query: string): Promise<Hit[]> {
	const terms = query.match(/[\p{L}\p{N}-]+/gu) ?? [];
	if (!terms.length) return [];
	const search = terms.slice(0, 8).map((w) => `all:${w}`).join(" AND ");
	const xml = new DOMParser().parseFromString(await getText(`https://export.arxiv.org/api/query?max_results=4&sortBy=relevance&search_query=${encodeURIComponent(search)}`), "text/xml");
	const get = (e: Element, tag: string) => plain(e.getElementsByTagName(tag)[0]?.textContent ?? "");
	return Array.from(xml.getElementsByTagName("entry"), (e) => ({
		title: `${get(e, "title")} (arXiv, ${get(e, "published").slice(0, 4)})`,
		url: get(e, "id").replace("http://", "https://").replace("/abs/", "/pdf/"),
		extract: get(e, "summary").slice(0, 300),
	}));
}

async function europePmc(query: string): Promise<Hit[]> {
	type Found = { resultList?: { result?: Array<{ title?: string; pmcid?: string; pubYear?: string; journalInfo?: { journal?: { title?: string } }; abstractText?: string }> } };
	const url = `https://www.ebi.ac.uk/europepmc/webservices/rest/search?format=json&resultType=core&pageSize=4&query=${encodeURIComponent(`${query} AND OPEN_ACCESS:y`)}`;
	const found = JSON.parse(await getText(url)) as Found;
	return (found.resultList?.result ?? [])
		.filter((r) => r.pmcid)
		.map((r) => ({
			title: `${plain(r.title)} (${r.journalInfo?.journal?.title ?? "Europe PMC"}, ${r.pubYear ?? ""})`,
			url: `https://www.ebi.ac.uk/europepmc/webservices/rest/${r.pmcid}/fullTextXML`,
			extract: plain(r.abstractText).slice(0, 300),
		}));
}

async function searchReferences(query: string, progress: Progress) {
	const id = `search:${query}`;
	progress.step({ id, kind: "search", text: query, state: "active" });
	const settled = await Promise.allSettled([wikipedia(query), arxiv(query), europePmc(query)]);
	const hits = settled.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
	const failed = settled.every((r) => r.status === "rejected");
	progress.step({ id, kind: "search", text: query, state: failed ? "failed" : "done", detail: hits.length ? t().stepResults(hits.length) : "" });
	const text = hits.length ? hits.map((h, i) => `${i + 1}. ${h.title}\n${h.url}\n${h.extract}`).join("\n\n") : "No results. Try fewer or different keywords.";
	return { text, failed };
}

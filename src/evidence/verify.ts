// The plugin's own check of the model's evidence: open each cited source and look for the quote.

import type { Claim, Source } from "../prompt";
import { findQuote } from "./match";
import { locateInPdf, PdfSpot } from "./pdf";
import { loadSource, SourceDoc } from "./source";

export interface QuoteCheck {
	/** "exact" and "close": the quote is there. "missing": the page opened but doesn't say it. "unreachable": couldn't open it. */
	state: "exact" | "close" | "missing" | "unreachable";
	doc?: SourceDoc;
	/** The quote as it stands in the source. */
	found?: string;
	/** For PDFs: where the quote is. */
	spots?: PdfSpot[];
	/** For PDFs: what is marked in the figure or table shown with it. */
	figureSpot?: PdfSpot;
	error?: string;
}

export const confirmed = (c: QuoteCheck | undefined) => c?.state === "exact" || c?.state === "close";

export async function checkSource(source: Source): Promise<QuoteCheck> {
	let doc: SourceDoc;
	try {
		doc = await loadSource(source.url);
	} catch (e) {
		return { state: "unreachable", error: e instanceof Error ? e.message : String(e) };
	}
	const text = doc.full;
	const match = findQuote(text, source.quote);
	if (!match) return { state: "missing", doc };
	const found = text.slice(match.start, match.end);
	return { state: match.level, doc, found, spots: doc.kind === "pdf" ? locateInPdf(doc, match.start, match.end) : undefined };
}

/** Checks every source of every claim at once, reporting each as it comes in. */
export async function checkClaims(claims: Claim[], report: (source: Source, check: QuoteCheck) => void): Promise<void> {
	const sources = claims.flatMap((c) => c.sources);
	await Promise.all(sources.map(async (s) => report(s, await checkSource(s))));
}

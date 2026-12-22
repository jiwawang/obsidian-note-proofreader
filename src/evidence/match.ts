// Finding a quote in a source's text. No Obsidian or DOM imports, so it can be tested in Node.

export interface QuoteMatch {
	/** "exact": word for word, ignoring spacing, case and punctuation. "close": nearly all the words, and every number. */
	level: "exact" | "close";
	/** Range in the source text. */
	start: number;
	end: number;
}

const LETTER = /[\p{L}\p{N}%]/u;
const DIGIT = /\p{Nd}/u;

/**
 * Text reduced to what has to match: letters and digits, without case, accents, ligatures,
 * spacing, hyphenation or punctuation (PDFs and web pages differ in all of those). Decimal
 * points and minus signs stay, because they change a number. `at[i]` is where the i-th
 * character came from.
 */
export function canonical(text: string): { text: string; at: number[] } {
	let out = "";
	const at: number[] = [];
	for (let i = 0; i < text.length; ) {
		const char = String.fromCodePoint(text.codePointAt(i)!);
		const next = text[i + char.length] ?? "";
		const prev = text[i - 1] ?? "";
		let keep = "";
		if (LETTER.test(char)) keep = [...char.normalize("NFKD").toLowerCase()].filter((c) => LETTER.test(c)).join("");
		else if (char === "." && DIGIT.test(prev) && DIGIT.test(next)) keep = ".";
		else if (/[-−–]/.test(char) && DIGIT.test(next) && !LETTER.test(prev) && !/[)\]]/.test(prev)) keep = "-";
		for (const c of keep) {
			out += c;
			at.push(i);
		}
		i += char.length;
	}
	return { text: out, at };
}

/** `end`, moved past the closing bracket or full stop that `wanted` ends with too, so a marker covers it. */
export function withClosing(source: string, end: number, wanted: string): number {
	const last = wanted.trim().slice(-1);
	return /[)\]}.!?"”’。）】」]/.test(last) && source[end] === last ? end + 1 : end;
}

/** Quotes shorter than this (in canonical characters) turn up by chance, so they prove nothing. */
const MIN_LENGTH = 8;

export function findQuote(source: string, quote: string): QuoteMatch | null {
	const s = canonical(source);
	// A quote with something left out: every part has to be there, in order and near each other.
	const parts = quote
		.split(/\s*(?:\[?…\]?|\[?\.{3}\]?)\s*/)
		.map((p) => canonical(p).text)
		.filter((p) => p.length >= 3);
	if (parts.join("").length < MIN_LENGTH) return null;
	const range = (from: number, to: number) => ({ start: s.at[from], end: withClosing(source, s.at[to - 1] + 1, quote) });

	for (let first = s.text.indexOf(parts[0]); first >= 0; first = s.text.indexOf(parts[0], first + 1)) {
		let end = first + parts[0].length;
		const rest = parts.slice(1).every((p) => {
			const i = s.text.indexOf(p, end);
			if (i < 0 || i - end > 1500) return false;
			end = i + p.length;
			return true;
		});
		if (rest) return { level: "exact", ...range(first, end) };
	}
	return findClose(source, quote);
}

/** Words, and numbers with their sign. */
const WORD = /[\p{L}\p{M}]+|[-−–]?\p{Nd}+(?:[.,]\p{Nd}+)*/gu;
const words = (text: string) =>
	Array.from(text.matchAll(WORD), (m) => {
		// In "10–20" or "x-5" the dash joins; it isn't a minus sign.
		const joined = /^[-−–]/.test(m[0]) && /[\p{L}\p{N})\]]/u.test(text[m.index - 1] ?? "") ? 1 : 0;
		return { text: canonical(m[0].slice(joined)).text, at: m.index + joined, end: m.index + m[0].length };
	});

/** The stretch of the source sharing the most words with the quote, if that's nearly all of them. */
function findClose(source: string, quote: string): QuoteMatch | null {
	const want = words(quote);
	if (want.length < 6) return null;
	const have = words(source);
	const need = new Map<string, number>();
	for (const w of want) need.set(w.text, (need.get(w.text) ?? 0) + 1);
	const size = want.length;
	const seen = new Map<string, number>();
	let shared = 0;
	let best = 0;
	let bestAt = -1;
	have.forEach((w, i) => {
		const n = (seen.get(w.text) ?? 0) + 1;
		seen.set(w.text, n);
		if (n <= (need.get(w.text) ?? 0)) shared++;
		if (i >= size) {
			const old = have[i - size].text;
			const m = seen.get(old)!;
			if (m <= (need.get(old) ?? 0)) shared--;
			seen.set(old, m - 1);
		}
		if (shared > best) {
			best = shared;
			bestAt = i;
		}
	});
	if (best / size < 0.85) return null;
	const window = have.slice(Math.max(0, bestAt - size + 1), bestAt + 1);
	const present = new Set(window.map((w) => w.text));
	// A wrong or missing number, or a dropped "not", is exactly what a check must not wave through.
	const strict = want.filter((w) => /\p{Nd}/u.test(w.text) || /^(not|no|never|without|cannot|nor)$/.test(w.text));
	if (strict.some((w) => !present.has(w.text))) return null;
	if (window.some((w) => /^(not|never|cannot)$/.test(w.text) && !need.has(w.text))) return null;
	return { level: "close", start: window[0].at, end: window[window.length - 1].end };
}

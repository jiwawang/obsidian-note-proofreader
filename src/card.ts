// The card under a passage: what is being checked, how, and the evidence. It keeps one DOM
// element for its whole life and updates it in place as progress comes in.

import { setIcon, setTooltip } from "obsidian";
import { drawable, drawChart } from "./chart";
import type { Step } from "./engines/types";
import { loadFigure } from "./evidence/figure";
import { drawSpot } from "./evidence/pdf";
import { bareURL, domainOf, loadSource } from "./evidence/source";
import { confirmed, QuoteCheck } from "./evidence/verify";
import { t } from "./i18n";
import type { Claim, ReviewResult, Source } from "./prompt";

export interface CardActions {
	/** Puts the model button into the card's header; returns what to call when the card goes. */
	modelButton(parent: HTMLElement): () => void;
	stop(): void;
	rerun(): void;
	close(): void;
	/** The pointer is over claim n (from 1), or over none (0). */
	pointAt(claim: number): void;
	/** Opens a picture at full size. */
	enlarge(picture: HTMLElement, caption: string): void;
	/** Whether PDF quotes get a picture and a button to save a highlighted copy. */
	pdfHighlights: boolean;
	saveHighlight(source: Source, check: QuoteCheck, claim: Claim): Promise<void>;
}

const STEP_ICONS: Record<Step["kind"], string> = { search: "search", open: "globe", find: "text-search", confirm: "highlighter", write: "pencil-line" };

export class ReviewCard {
	readonly el: HTMLElement;
	private title: HTMLElement;
	private buttons: HTMLElement;
	private body: HTMLElement;
	private explanation: HTMLElement;
	private claimList: HTMLElement;
	private charts: HTMLElement;
	private trail: HTMLDetailsElement;
	private trailTitle: HTMLElement;
	private steps: HTMLElement;
	private stepRows = new Map<string, HTMLElement>();
	private claims: Claim[] = [];
	private checks = new Map<Source, QuoteCheck>();
	private startedAt = Date.now();
	/** How long the model took, once it has answered. */
	private seconds = 0;
	private hideTimer = 0;
	private stayOpen = false;
	private visualsButton: HTMLElement | null = null;
	private release: () => void;

	constructor(private actions: CardActions) {
		this.el = createDiv({ cls: "np-card is-running" });
		// The editor's scroller turns mousedown into cursor moves; keep clicks and text selection inside the card.
		this.el.addEventListener("mousedown", (e) => e.stopPropagation());
		this.el.addEventListener("pointerdown", () => this.keep());

		const head = this.el.createDiv({ cls: "np-card-head" });
		this.title = head.createDiv({ cls: "np-card-title", attr: { role: "status" } });
		this.buttons = head.createDiv({ cls: "np-card-buttons" });
		this.release = actions.modelButton(this.buttons);
		this.iconButton("square", t().stop, () => actions.stop()).addClass("np-card-stop");
		this.iconButton("x", t().close, () => actions.close()).addClass("np-card-close");

		this.body = this.el.createDiv({ cls: "np-card-body" });
		this.explanation = this.body.createDiv({ cls: "np-card-text" });
		this.claimList = this.body.createDiv({ cls: "np-claims" });
		this.charts = this.body.createDiv({ cls: "np-charts" });
		this.trail = this.body.createEl("details", { cls: "np-trail" });
		this.trail.open = true;
		this.trailTitle = this.trail.createEl("summary");
		this.steps = this.trail.createEl("ol");
		this.setTitle(t().cardStarting);
		this.updateTrail();
	}

	private iconButton(icon: string, label: string, onClick: () => void): HTMLElement {
		const b = this.buttons.createEl("button", { cls: "np-icon-button clickable-icon", attr: { type: "button", "aria-label": label } });
		setIcon(b, icon);
		b.addEventListener("click", onClick);
		return b;
	}

	private setTitle(text: string) {
		this.title.setText(text);
	}

	// ---------- while it runs ----------

	setClaims(texts: string[]) {
		this.claims = texts.map((text) => ({ text, status: "unverified", note: "", sources: [] }));
		this.setTitle(t().cardChecking(texts.length));
		this.claimList.empty();
		texts.forEach((text, i) => this.claimRow(i, text));
	}

	step(step: Step) {
		let row = this.stepRows.get(step.id);
		if (!row) {
			row = this.steps.createEl("li");
			this.stepRows.set(step.id, row);
		}
		row.className = `np-step is-${step.state}`;
		row.empty();
		setIcon(row.createSpan({ cls: "np-step-icon" }), step.kind === "open" && /\.pdf$|\/pdf\//i.test(bareURL(step.url ?? "")) ? "file-text" : STEP_ICONS[step.kind]);
		const line = row.createSpan({ cls: "np-step-text" });
		if (step.kind === "search") line.append(t().stepSearch, " ", createSpan({ cls: "np-step-what", text: step.text || "…" }));
		else if (step.kind === "open") line.append(t().stepOpen, " ", createSpan({ cls: "np-step-what", text: step.text || domainOf(step.url ?? "") }));
		else if (step.kind === "find") line.append(t().stepFind, " ", createSpan({ cls: "np-step-what", text: step.text || domainOf(step.url ?? "") }));
		else line.append(step.kind === "write" ? t().stepWrite : (step.text ?? ""));
		const detail = [step.kind === "open" && step.text ? domainOf(step.url ?? "") : "", step.detail].filter(Boolean).join(" · ");
		if (detail) line.createSpan({ cls: "np-step-detail", text: detail });
		this.updateTrail();
	}

	private updateTrail() {
		const n = this.stepRows.size;
		this.trailTitle.setText(this.seconds ? t().trailDone(n, this.seconds) : t().trail(n));
		this.trail.toggleClass("is-empty", !n);
	}

	// ---------- results ----------

	/** The model has answered; the quotes are still being checked. */
	showResult(result: ReviewResult, fixes: number) {
		this.claims = result.claims;
		this.el.removeClass("is-running");
		this.el.addClass(fixes ? "is-fixed" : "is-ok");
		this.explanation.setText(result.explanation);
		this.claimList.empty();
		this.claims.forEach((c, i) => this.claimRow(i, c.text));
		void this.showCharts(result);
		for (const [id, row] of this.stepRows) if (id === "write") row.className = "np-step is-done";
		this.trail.open = false;
		this.seconds = Math.max(1, Math.round((Date.now() - this.startedAt) / 1000));
		this.updateTrail();
		this.updateTitle(fixes, this.claims.some((c) => c.sources.length));
	}

	private async showCharts(result: ReviewResult) {
		for (const chart of result.charts) {
			const doc = await loadSource(chart.url).catch(() => null);
			if (!doc || !drawable(chart, doc.full)) continue;
			drawChart(this.charts, chart, doc.full);
			this.offerTextOnly();
			const foot = this.charts.lastElementChild!.querySelector(".np-chart-foot")!;
			foot.createEl("a", { text: domainOf(chart.url), href: bareURL(chart.url), attr: { target: "_blank", rel: "noopener" } });
		}
	}

	/** Once there's a figure or chart: a button that switches this result between text only and with visuals. */
	private offerTextOnly() {
		if (this.visualsButton) return;
		const button = this.iconButton("image", t().hideVisuals, () => {
			const off = !this.el.hasClass("is-text-only");
			this.el.toggleClass("is-text-only", off);
			setIcon(button, off ? "image-off" : "image");
			button.setAttribute("aria-label", off ? t().showVisuals : t().hideVisuals);
		});
		this.visualsButton = button;
		this.buttons.querySelector(".np-card-stop")!.before(button);
	}

	/** A picture that opens larger when clicked. */
	private picture(parent: HTMLElement, content: HTMLElement, caption: string, cls: string) {
		const b = parent.createEl("button", { cls, attr: { type: "button", "aria-label": `${t().enlarge}: ${caption}` } });
		b.append(content);
		b.addEventListener("click", () => this.actions.enlarge(content, caption));
	}

	setCheck(source: Source, check: QuoteCheck) {
		this.checks.set(source, check);
		const i = this.claims.findIndex((c) => c.sources.includes(source));
		if (i >= 0) this.fillClaim(i);
	}

	/** Every quote has been checked. */
	finish(fixes: number) {
		this.updateTitle(fixes, false);
	}

	private updateTitle(fixes: number, checking: boolean) {
		const open = this.claims.filter((c) => c.status === "disputed" || c.status === "unverified" || (!checking && !this.isBacked(c))).length;
		this.setTitle(fixes ? t().cardFixed(fixes) : open ? t().cardOpen(open) : t().cardOk);
		this.el.toggleClass("has-doubt", !fixes && open > 0);
	}

	/** The claims' statuses for the passage: one whose quotes couldn't be confirmed counts as open. */
	statuses(): string[] {
		return this.claims.map((c) => (c.sources.length && !this.isBacked(c) ? "unverified" : c.status));
	}

	private isBacked = (c: Claim) => c.sources.some((s) => confirmed(this.checks.get(s)));

	fail(message: string) {
		this.el.removeClass("is-running", "is-ok", "is-fixed");
		this.el.addClass("is-failed");
		this.setTitle(t().cardFailed);
		this.explanation.setText(message);
		this.trail.open = false;
		this.updateTrail();
		for (const row of this.stepRows.values()) row.removeClass("is-active");
		const again = this.explanation.createDiv({ cls: "np-card-actions" }).createEl("button", { text: t().tryAgain, attr: { type: "button" } });
		again.addEventListener("click", () => this.actions.rerun());
	}

	// ---------- claims ----------

	private claimRow(i: number, text: string) {
		const row = this.claimList.createEl("details", { cls: "np-claim-row" });
		const head = row.createEl("summary");
		head.createSpan({ cls: "np-claim-number", text: String(i + 1) });
		head.createSpan({ cls: "np-claim-text", text });
		head.createSpan({ cls: "np-claim-status" });
		row.createDiv({ cls: "np-claim-body" });
		row.addEventListener("mouseenter", () => this.actions.pointAt(i + 1));
		row.addEventListener("mouseleave", () => this.actions.pointAt(0));
		// Nothing to open until there's a result.
		head.addEventListener("click", (e) => {
			if (this.el.hasClass("is-running")) e.preventDefault();
		});
		if (this.el.hasClass("is-running")) row.addClass("is-waiting");
		else {
			const first = this.claims.findIndex((c) => c.status === "corrected" || c.status === "disputed");
			row.open = i === Math.max(0, first);
			this.fillClaim(i);
		}
	}

	private fillClaim(i: number) {
		const claim = this.claims[i];
		const row = this.claimList.children[i] as HTMLDetailsElement;
		const checking = claim.sources.some((s) => !this.checks.has(s));
		const backed = this.isBacked(claim);
		row.className = `np-claim-row is-${claim.status}${checking ? " is-checking" : backed || !claim.sources.length ? "" : " is-unbacked"}`;
		const label = t().claimStatus[claim.status];
		row.querySelector(".np-claim-status")!.setText(checking ? t().claimChecking : backed || !claim.sources.length ? label : t().notConfirmed(label));
		const body = row.querySelector<HTMLElement>(".np-claim-body")!;
		body.empty();
		if (claim.note) body.createDiv({ cls: "np-claim-note", text: claim.note });
		if (claim.status === "corrected" && !checking && !backed) body.createDiv({ cls: "np-claim-warning", text: t().unbackedFix });
		for (const s of claim.sources) this.sourceBlock(body, s, claim);
	}

	private sourceBlock(parent: HTMLElement, source: Source, claim: Claim) {
		const check = this.checks.get(source);
		const block = parent.createDiv({ cls: `np-source is-${check?.state ?? "checking"}` });
		const pdf = check?.doc?.kind === "pdf";
		const page = check?.spots?.[0]?.page;

		const head = block.createEl("a", { cls: "np-source-head", href: linkTo(source, check), attr: { target: "_blank", rel: "noopener" } });
		setIcon(head.createSpan({ cls: "np-source-icon" }), pdf ? "file-text" : "globe");
		head.createSpan({ cls: "np-source-title", text: source.title || check?.doc?.title || domainOf(source.url) });
		head.createSpan({ cls: "np-source-site", text: domainOf(source.url) });

		// The marker is drawn only over words the plugin found on the page itself.
		if (source.quote) block.createEl("blockquote", { cls: "np-quote" }).createEl("mark", { text: source.quote });

		const foot = block.createDiv({ cls: "np-source-foot" });
		const verdict = foot.createSpan({ cls: "np-verdict" });
		setIcon(verdict.createSpan(), !check ? "loader" : confirmed(check) ? "check" : check.state === "missing" ? "x" : "circle-help");
		verdict.createSpan({ text: [t().quoteCheck[check?.state ?? "checking"], page ? t().page(page) : ""].filter(Boolean).join(" · ") });
		if (check?.error) setTooltip(verdict, check.error);

		const figure = source.figure && check?.doc ? loadFigure(check.doc, source, check.spots).catch(() => null) : Promise.resolve(null);
		void figure.then((f) => {
			if (!f) return;
			const place = createDiv({ cls: "np-figure" });
			foot.before(place);
			this.picture(place, f.el, source.figure, "np-picture");
			// A figure that won't load leaves no empty frame behind.
			f.el.addEventListener("error", () => place.remove());
			// A web picture can't be marked itself, so the caption it was found by is.
			if (f.caption) place.createDiv({ cls: "np-figure-caption" }).createEl("mark", { text: f.caption });
			if (check) check.figureSpot = f.spot;
			block.toggleClass("has-marked-figure", f.showsQuote);
			this.offerTextOnly();
		});

		if (!this.actions.pdfHighlights || !pdf || !check?.spots?.length) return;
		const picture = createDiv({ cls: "np-pdf-spot" });
		foot.before(picture);
		void drawSpot(check.doc!, check.spots[0]).then(
			(canvas) => {
				// A few words from a narrow column would otherwise be blown up to the card's width.
				canvas.style.maxWidth = `${Math.round(canvas.width / 1.7)}px`;
				this.picture(picture, canvas, `${t().page(page!)}: ${source.quote}`, "np-picture is-excerpt");
				block.addClass("has-picture");
			},
			() => picture.remove(),
		);
		const save = foot.createEl("button", { cls: "np-save-pdf", attr: { type: "button" } });
		setIcon(save.createSpan(), "highlighter");
		save.createSpan({ text: t().openHighlighted });
		save.addEventListener("click", () => {
			save.disabled = true;
			void this.actions.saveHighlight(source, check, claim).finally(() => (save.disabled = false));
		});
	}

	// ---------- hiding ----------

	/** Hides the card after `ms`, unless the reader is pointing at it or has clicked in it. */
	hideAfter(ms: number) {
		if (ms <= 0 || this.stayOpen) return;
		this.hideTimer = window.setTimeout(() => {
			if (this.stayOpen) return;
			if (this.el.matches(":hover")) this.hideAfter(2000);
			else this.actions.close();
		}, ms);
	}

	/** Call when the card won't be shown again. */
	destroy() {
		window.clearTimeout(this.hideTimer);
		this.release();
	}

	/** The reader is using the card: leave it open. */
	keep() {
		this.stayOpen = true;
		window.clearTimeout(this.hideTimer);
	}
}

/** The source, opened at the quote: PDF viewers take a page, browsers mark the text itself. */
function linkTo(source: Source, check: QuoteCheck | undefined): string {
	const url = bareURL(source.url);
	// Europe PMC's full text is raw XML; send people to its article page.
	const pmc = url.match(/europepmc\/webservices\/rest\/(PMC\d+)\//);
	if (pmc) return `https://europepmc.org/article/PMC/${pmc[1]}`;
	const page = check?.spots?.[0]?.page;
	if (page) return `${url}#page=${page}`;
	if (!check?.found) return source.url;
	const words = check.found.trim().split(/\s+/);
	const part = (w: string[]) => encodeURIComponent(w.join(" ")).replace(/-/g, "%2D");
	return `${url}#:~:text=${words.length > 10 ? `${part(words.slice(0, 5))},${part(words.slice(-5))}` : part(words)}`;
}

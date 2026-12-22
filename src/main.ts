import { Editor, getLanguage, MarkdownFileInfo, MarkdownView, Menu, MenuItem, normalizePath, Notice, Plugin, TFile } from "obsidian";
import { Transaction } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { animateRevision, cardState, ClaimMark, clearPending, flashChecked, isAnimating, markClaims, markPending, proofreaderExtension, setCardHidden, showCard } from "./animation";
import { ReviewCard } from "./card";
import { ModelCatalog } from "./catalog";
import { listClaudeModels, reviewPassage } from "./claude";
import { HarnessRegistry, harness } from "./engines/registry";
import { Effort, EngineId, fitEffort, Progress } from "./engines/types";
import { findQuote } from "./evidence/match";
import { highlightPdf } from "./evidence/pdf";
import { checkClaims, confirmed, QuoteCheck } from "./evidence/verify";
import { Claim, keepOuterWhitespace, ReviewError, ReviewInput, ReviewResult, Source } from "./prompt";
import { listModels, reviewPassageOpenAI, reviewWithSources } from "./openai";
import { applyPermanentMark, computeHunks, Hunk, joinRevised, mapOffset } from "./diff";
import { setLanguage, t } from "./i18n";
import { CheckModal, PictureModal } from "./modal";
import { DEFAULT_PARAMS } from "./params";
import { closePicker, modelButton } from "./picker";
import { apiProviderName, DEFAULT_SETTINGS, keySecretOf, keySlot, ProofreaderSettings, ProofreaderSettingTab } from "./settings";
import { adoptShared, clearShared, writeShared } from "./shared";

const HIGHLIGHT_CLASSES = ["np-hl-gray", "np-hl-blue", "np-hl-theme"];

/** Long enough for a thorough check at high effort; after this something is stuck. */
const TIME_LIMIT = 8 * 60_000;

/** The model that will do the next check. */
export interface Choice {
	engine: EngineId;
	engineName: string;
	model: string;
	modelLabel: string;
	/** Null when the model has no effort setting. */
	effort: Effort | null;
}

export default class NoteProofreaderPlugin extends Plugin {
	declare settings: ProofreaderSettings;
	readonly registry = new HarnessRegistry((id) => this.settings.appPaths[id] ?? "");
	readonly catalog = new ModelCatalog(this.app, () => this.settings);
	private choiceListeners = new Set<() => void>();
	private cards = new WeakMap<HTMLElement, ReviewCard>();
	private jobs = new Map<EditorView, { controller: AbortController; done: Promise<void> }>();
	private altTapAt = 0;
	private altAlone = false;

	async onload() {
		setLanguage(getLanguage());
		await this.loadSettings();
		this.applyHighlightColor();
		this.addSettingTab(new ProofreaderSettingTab(this.app, this));
		this.registerEditorExtension(proofreaderExtension);
		this.register(this.registry.onChange(() => this.choiceChanged()));
		this.register(closePicker);

		// The model in use and how much of the plan is spent, always one click away.
		const status = this.addStatusBarItem();
		status.addClass("np-status");
		this.register(modelButton(this, status));
		// Ask the installed apps once Obsidian has settled, so startup isn't slowed.
		this.app.workspace.onLayoutReady(() => {
			const timer = window.setTimeout(() => void this.registry.refresh(), 2500);
			this.register(() => window.clearTimeout(timer));
		});

		this.addCommand({
			id: "review",
			name: t().cmdReview,
			editorCheckCallback: (checking, editor, ctx) => {
				if (!editor.somethingSelected()) return false;
				if (!checking) void this.run(editor, ctx, "");
				return true;
			},
		});
		this.addCommand({
			id: "review-with-requirements",
			name: t().cmdReviewExtra,
			editorCheckCallback: (checking, editor, ctx) => {
				if (!editor.somethingSelected()) return false;
				if (!checking) void this.askAndRun(editor, ctx);
				return true;
			},
		});
		this.addCommand({
			id: "remove-highlights",
			name: t().cmdRemoveHighlights,
			editorCheckCallback: (checking, editor) => {
				if (!editor.somethingSelected()) return false;
				if (!checking) this.removeHighlights(editor);
				return true;
			},
		});
		this.addCommand({
			id: "cancel",
			name: t().cmdCancel,
			editorCheckCallback: (checking, editor) => {
				const cm = cmOf(editor);
				const job = cm && this.jobs.get(cm);
				if (!job) return false;
				if (!checking) job.controller.abort();
				return true;
			},
		});
		this.addCommand({
			id: "show-last-result",
			name: t().cmdShowCard,
			editorCheckCallback: (checking, editor) => {
				const cm = cmOf(editor);
				if (!cm || !cardState(cm)?.hidden) return false;
				if (!checking) this.reopenCard(cm);
				return true;
			},
		});
		this.addCommand({
			id: "demo",
			name: t().cmdDemo,
			editorCallback: (editor) => void this.demo(editor),
		});

		this.registerEvent(
			this.app.workspace.on("editor-menu", (menu: Menu, editor: Editor, ctx: MarkdownView | MarkdownFileInfo) => {
				if (!editor.somethingSelected()) return;
				// The menu shows just the brand ("Veritas Howler"), not the full "- Note Proofreader" name.
				const name = this.manifest.name.split(" - ")[0];
				menu.addItem((item) => {
					item.setTitle(name).setIcon("spell-check").setSection("selection");
					// setSubmenu exists at runtime but isn't in the public typings; fall back to flat items.
					const sub = (item as MenuItem & { setSubmenu?: () => Menu }).setSubmenu?.();
					const target = sub ?? menu;
					if (!sub) item.setTitle(`${name}${t().sep}${t().menuReview}`).onClick(() => void this.askAndRun(editor, ctx));
					else target.addItem((i) => i.setTitle(t().menuReview).setIcon("spell-check").onClick(() => void this.askAndRun(editor, ctx)));
					target.addItem((i) =>
						i
							.setTitle(sub ? t().menuRemoveHighlights : `${name}${t().sep}${t().menuRemoveHighlights}`)
							.setIcon("eraser")
							.setSection("selection")
							.onClick(() => this.removeHighlights(editor)),
					);
				});
			}),
		);

		// Double-tap Alt: two presses of Alt on its own within the configured interval.
		this.registerDomEvent(document, "keydown", (e) => {
			if (e.key === "Alt") {
				if (!e.repeat) this.altAlone = true;
			} else {
				this.altAlone = false;
				this.altTapAt = 0;
			}
		});
		this.registerDomEvent(document, "keyup", (e) => {
			if (e.key !== "Alt") return;
			if (!this.altAlone || !this.settings.doubleAlt) return;
			const now = Date.now();
			if (now - this.altTapAt <= this.settings.doubleAltMs) {
				this.altTapAt = 0;
				this.reviewActiveSelection();
			} else {
				this.altTapAt = now;
			}
		});
	}

	onunload() {
		for (const job of this.jobs.values()) job.controller.abort();
		document.body.classList.remove(...HIGHLIGHT_CLASSES);
	}

	/** Changed text is written as ==highlight==; this picks how highlights (and the waiting shimmer) look. */
	applyHighlightColor() {
		const cls = `np-hl-${this.settings.highlightColor}`;
		for (const c of HIGHLIGHT_CLASSES) document.body.classList.toggle(c, c === cls);
	}

	async loadSettings() {
		const saved = (await this.loadData()) as Partial<ProofreaderSettings> | null;
		this.settings = { ...DEFAULT_SETTINGS, ...saved };
		// 0.3.x had an on/off "light blue" switch, on by default. Off meant the theme's colour;
		// on (the old default) moves to the new default, gray.
		const legacy = saved as { blueHighlight?: boolean } | null;
		if (typeof legacy?.blueHighlight === "boolean" && !saved?.highlightColor) {
			this.settings.highlightColor = legacy.blueHighlight ? "gray" : "theme";
		}
		delete (this.settings as { blueHighlight?: boolean }).blueHighlight;
		// Up to 0.4.1, one key served every provider. Hand it to the provider it belongs to:
		// Anthropic keys start with "sk-ant-"; anything else goes to the OpenAI-compatible preset.
		const legacyKey = (saved as { apiKeySecret?: string } | null)?.apiKeySecret;
		if (legacyKey && !saved?.keySecrets) {
			const value = this.app.secretStorage.getSecret(legacyKey) ?? "";
			const slot = value.startsWith("sk-ant-") ? "anthropic" : keySlot({ ...this.settings, provider: "openai" });
			this.settings.keySecrets = { [slot]: legacyKey };
		}
		delete (this.settings as { apiKeySecret?: string }).apiKeySecret;
		// Up to 0.4.0, a duration of 0 meant "stay until closed"; that's now the auto-hide switch.
		if (saved && saved.feedbackAutoHide === undefined && saved.feedbackSeconds === 0) {
			this.settings.feedbackAutoHide = false;
			this.settings.feedbackSeconds = DEFAULT_SETTINGS.feedbackSeconds;
		}
		// Set up once per device: a vault without keys starts from what another vault left.
		if (this.settings.shareAcrossVaults) {
			if (adoptShared(this.app, this.settings)) await this.saveData(this.settings);
			writeShared(this.app, this.settings);
		}
		// Keys edited in Obsidian's keychain (same ID, new value) reach the shared copy too.
		this.registerEvent(
			this.app.secretStorage.on("changed", () => {
				if (this.settings.shareAcrossVaults) writeShared(this.app, this.settings);
			}),
		);
	}

	async saveSettings() {
		await this.saveData(this.settings);
		if (this.settings.shareAcrossVaults) writeShared(this.app, this.settings);
	}

	/** Turning sharing off removes the device-wide copy; turning it on writes it again. */
	async setShareAcrossVaults(on: boolean) {
		this.settings.shareAcrossVaults = on;
		if (!on) clearShared();
		await this.saveSettings();
	}

	private reviewActiveSelection() {
		const view = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (!view || !view.editor.somethingSelected()) return;
		void this.run(view.editor, view, "");
	}

	// ---------- which model ----------

	/** The user's pick; until there is one, the first thing that works. */
	choice(): Choice {
		const s = this.settings;
		let engine = s.engine;
		if (!engine) engine = this.hasApiKey() ? "api" : (this.registry.all().find((i) => i.status === "ready")?.id ?? "codex");
		if (engine === "api") {
			const claude = s.provider === "anthropic";
			const model = claude ? s.model : s.openaiModel;
			return { engine, engineName: apiProviderName(s), model, modelLabel: model || t().noModel, effort: claude && !model.includes("haiku") ? s.effort : null };
		}
		const { models } = this.registry.get(engine);
		const wanted = s.appModels[engine];
		const model = models.find((m) => m.id === wanted) ?? (wanted && !models.length ? undefined : (models.find((m) => m.isDefault) ?? models[0]));
		const name = harness(engine).name;
		return {
			engine,
			engineName: name,
			model: model?.id ?? wanted ?? "",
			modelLabel: model?.label ?? wanted ?? name,
			effort: fitEffort(s.appEfforts[engine] ?? "medium", model),
		};
	}

	async choose(pick: { engine: EngineId; model?: string; effort?: Effort }) {
		const s = this.settings;
		s.engine = pick.engine;
		if (pick.engine === "api") {
			if (pick.model !== undefined && s.provider === "anthropic") s.model = pick.model;
			else if (pick.model !== undefined) s.openaiModel = pick.model;
			if (pick.effort) s.effort = pick.effort;
		} else {
			if (pick.model) s.appModels = { ...s.appModels, [pick.engine]: pick.model };
			if (pick.effort) s.appEfforts = { ...s.appEfforts, [pick.engine]: pick.effort };
		}
		this.choiceChanged();
		await this.saveSettings();
	}

	onChoiceChange(fn: () => void): () => void {
		this.choiceListeners.add(fn);
		return () => void this.choiceListeners.delete(fn);
	}

	choiceChanged() {
		for (const fn of [...this.choiceListeners]) fn();
	}

	private apiKey(): string {
		const id = keySecretOf(this.settings);
		return id ? (this.app.secretStorage.getSecret(id) ?? "") : "";
	}

	hasApiKey = () => !!this.apiKey();
	apiName = () => apiProviderName(this.settings);

	/** Asks the API provider for its models, which proves the address and key work and costs nothing. Returns the problem, or "". */
	async testApi(): Promise<string> {
		const s = this.settings;
		try {
			if (s.provider === "anthropic") await listClaudeModels(this.apiKey(), s.baseURL.trim());
			else {
				const models = await listModels(s.openaiBaseURL, this.apiKey());
				if (s.openaiModel && models.length && !models.includes(s.openaiModel)) return t().modelNotListed(s.openaiModel);
			}
			return "";
		} catch (e) {
			return e instanceof Error ? e.message : String(e);
		}
	}

	openSettings() {
		// Obsidian doesn't type the settings window, but plugins have always opened it this way.
		const { setting } = this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } };
		setting?.open();
		setting?.openTabById(this.manifest.id);
		void this.registry.refreshIfStale();
	}

	// ---------- checking a passage ----------

	private async askAndRun(editor: Editor, ctx: MarkdownView | MarkdownFileInfo) {
		const extra = await new CheckModal(this, editor.getSelection()).ask();
		if (extra === null) return;
		if (extra !== this.settings.lastExtra) {
			this.settings.lastExtra = extra;
			await this.saveSettings();
		}
		await this.run(editor, ctx, extra);
	}

	private async run(editor: Editor, ctx: MarkdownView | MarkdownFileInfo, extra: string) {
		const cm = cmOf(editor);
		if (!cm) {
			new Notice(t().unsupportedEditor);
			return;
		}
		const { from, to, empty } = cm.state.selection.main;
		if (!empty) await this.check(cm, ctx.file?.basename ?? "", from, to, extra);
	}

	/** Why a check can't start with the current choice, or "". */
	private async problem(): Promise<string> {
		const { engine } = this.choice();
		if (engine === "api") {
			if (!this.apiKey()) return t().needKey(this.manifest.name);
			const { provider, openaiBaseURL, openaiModel } = this.settings;
			return provider === "openai" && (!openaiBaseURL || !openaiModel) ? t().needEndpoint(this.manifest.name) : "";
		}
		if (this.registry.get(engine).status !== "ready") await this.registry.refresh();
		// With nothing picked yet, another app may turn out to be the one that's ready.
		const now = this.choice();
		if (now.engine === "api") return this.problem();
		const { name } = harness(now.engine);
		const { status, error } = this.registry.get(now.engine);
		if (status === "ready") return "";
		if (!this.settings.engine) return t().needEngine(this.manifest.name);
		return status === "signed-out" ? t().notReady(name) : status === "missing" ? t().notReady(name) : `${t().appFailed(name)} ${error ?? ""}`;
	}

	private async check(cm: EditorView, noteTitle: string, from: number, to: number, extra: string) {
		if (this.jobs.has(cm) || isAnimating(cm)) {
			new Notice(t().busy);
			return;
		}
		const doc = cm.state.doc.toString();
		const original = doc.slice(from, to);
		if (!original.trim()) return;

		const controller = new AbortController();
		const { signal } = controller;
		let finished!: () => void;
		this.jobs.set(cm, { controller, done: new Promise((resolve) => (finished = resolve)) });
		const endJob = () => {
			this.jobs.delete(cm);
			finished();
		};
		const problem = await this.problem();
		if (problem) {
			endJob();
			new Notice(problem, 8000);
			return;
		}

		const { pdfHighlights, findSources, figures, charts } = this.settings;
		const rerun = async () => {
			const at = cardState(cm);
			if (!at) return;
			const running = this.jobs.get(cm);
			running?.controller.abort();
			await running?.done;
			await this.check(cm, noteTitle, at.from, at.to, extra);
		};
		const card = new ReviewCard({
			modelButton: (parent) => modelButton(this, parent, () => ({ label: this.jobs.has(cm) ? t().restart : t().checkAgain, run: () => void rerun() })),
			stop: () => controller.abort(),
			rerun: () => void rerun(),
			close: () => {
				controller.abort();
				this.closeCard(cm);
			},
			pointAt: (claim) => {
				if (claim) cm.dom.dataset.npClaim = String(claim);
				else delete cm.dom.dataset.npClaim;
			},
			enlarge: (picture, caption) => new PictureModal(this, picture, caption).open(),
			pdfHighlights,
			saveHighlight: (source, check, claim) => this.saveHighlight(source, check, claim),
		});
		this.forgetCard(cm);
		this.cards.set(card.el, card);
		showCard(cm, from, to, card.el);
		markPending(cm, from, to);
		// The selection has done its job, and its colour would hide the underlines.
		const { main } = cm.state.selection;
		if (main.from === from && main.to === to) cm.dispatch({ selection: { anchor: to } });

		/** Underlines claims, found in the original passage; `hunks` say how it has changed since. */
		const underline = (at: number, claims: Array<{ text: string; status: string }>, hunks: Hunk[]) => {
			const marks = claims.map((c, i): ClaimMark | null => {
				const start = original.indexOf(c.text);
				const found = start >= 0 ? { start, end: start + c.text.length } : findQuote(original, c.text);
				return found && { from: at + mapOffset(hunks, found.start, 1), to: at + mapOffset(hunks, found.end, -1), claim: i + 1, status: c.status };
			});
			markClaims(cm, marks.filter((m) => m !== null));
		};
		const progress: Progress = {
			claims: (texts) => {
				if (signal.aborted) return;
				card.setClaims(texts);
				const now = cardState(cm);
				if (now?.el === card.el && cm.state.doc.sliceString(now.from, now.to) === original) {
					underline(now.from, texts.map((text) => ({ text, status: "open" })), [{ type: "keep", text: original }]);
				}
			},
			step: (step) => card.step(step),
			usage: (windows) => {
				const { engine } = this.choice();
				if (engine !== "api") this.registry.setUsage(engine, windows);
			},
		};

		let result: ReviewResult;
		const limit = window.setTimeout(() => controller.abort("timeout"), TIME_LIMIT);
		try {
			const input: ReviewInput = { noteTitle, doc, from, to, contextChars: this.settings.contextChars, extra, customRules: this.settings.customPrompt, figures, charts };
			result = await this.ask(input, findSources, progress, signal);
		} catch (e) {
			const mine = cardState(cm)?.el === card.el;
			if (mine) markClaims(cm, []);
			if (signal.aborted && signal.reason !== "timeout") {
				if (mine) this.closeCard(cm);
			} else card.fail(signal.aborted ? t().timedOut : e instanceof ReviewError ? e.message : t().failed(String(e)));
			return;
		} finally {
			window.clearTimeout(limit);
			try {
				clearPending(cm);
			} catch {
				// The editor was closed while we waited.
			}
			endJob();
		}

		// The note may have been edited while the model was working; find the passage again.
		const start = locate(cm.state.doc.toString(), original, from);
		if (start < 0) {
			card.fail(t().changedWhileWaiting);
			markClaims(cm, []);
			return;
		}

		const hunks = applyPermanentMark(computeHunks(original, keepOuterWhitespace(original, result.revised)), DEFAULT_PARAMS.mark);
		const revised = joinRevised(hunks);
		const fixes = hunks.filter((h) => h.type === "change").length;
		markClaims(cm, []);
		card.showResult(result, fixes);
		const checking = this.confirmQuotes(card, result.claims);
		if (!fixes) flashChecked(cm, start, start + original.length, DEFAULT_PARAMS);
		else {
			await animateRevision(cm, start, original, revised, hunks, DEFAULT_PARAMS, this.settings.animate);
			// The rewrite replaced the passage piece by piece; pin the card to the whole of it again.
			if (cardState(cm)?.el === card.el) showCard(cm, start, start + revised.length, card.el);
		}
		if (cardState(cm)?.el === card.el) underline(start, result.claims, hunks);
		await checking;
		card.finish(fixes);
		// Show in the passage which claims turned out to lack a confirmed source.
		const now = cardState(cm);
		if (now?.el === card.el && !now.hidden && cm.state.doc.sliceString(start, start + revised.length) === revised) {
			const statuses = card.statuses();
			underline(start, result.claims.map((c, i) => ({ text: c.text, status: statuses[i] })), hunks);
		}
		if (this.settings.feedbackAutoHide) card.hideAfter(this.settings.feedbackSeconds * 1000);
	}

	/** Runs the check with the chosen model. */
	private ask(input: ReviewInput, sources: boolean, progress: Progress, signal: AbortSignal): Promise<ReviewResult> {
		const c = this.choice();
		if (c.engine !== "api") {
			return harness(c.engine).review({ path: this.registry.get(c.engine).path, model: c.model, effort: c.effort, sources, input, signal, progress });
		}
		const key = this.apiKey();
		if (this.settings.provider === "anthropic") return reviewPassage(this.settings, key, input, sources, progress, signal);
		return sources ? reviewWithSources(this.settings, key, input, progress, signal) : reviewPassageOpenAI(this.settings, key, input, signal);
	}

	/** Opens every cited source and looks for its quote, showing each answer as it arrives. */
	private async confirmQuotes(card: ReviewCard, claims: Claim[]) {
		const total = claims.reduce((n, c) => n + c.sources.length, 0);
		if (!total) return;
		card.step({ id: "confirm", kind: "confirm", text: t().confirming(total), state: "active" });
		let found = 0;
		await checkClaims(claims, (source, check) => {
			if (confirmed(check)) found++;
			card.setCheck(source, check);
		});
		card.step({ id: "confirm", kind: "confirm", text: t().confirmedQuotes(found, total), state: "done" });
	}

	/** Saves the PDF into the vault with the quote highlighted, and opens it there. */
	private async saveHighlight(source: Source, check: QuoteCheck, claim: Claim) {
		const { doc, spots } = check;
		if (!doc?.pdf || !spots?.length) return;
		try {
			const { vault, workspace } = this.app;
			const folder = normalizePath(this.settings.pdfFolder || DEFAULT_SETTINGS.pdfFolder);
			const name = (source.title || doc.title).replace(/[\\/:*?"<>|#^[\]]/g, " ").replace(/\s+/g, " ").trim().slice(0, 90) || "source";
			const path = normalizePath(`${folder}/${name}.pdf`);
			const existing = vault.getAbstractFileByPath(path);
			// Add to the copy already in the vault, so quotes from several checks collect in one PDF.
			const base = existing instanceof TFile ? await vault.readBinary(existing) : doc.pdf.data;
			const marks = check.figureSpot ? [...spots, check.figureSpot] : spots;
			const data = await highlightPdf(base, marks, `${claim.text}\n\n${claim.note}\n\n${doc.url}`);
			if (existing instanceof TFile) await vault.modifyBinary(existing, data);
			else {
				if (!vault.getAbstractFileByPath(folder)) await vault.createFolder(folder);
				await vault.createBinary(path, data);
			}
			await workspace.openLinkText(`${path}#page=${spots[0].page}`, "", "split");
		} catch (e) {
			new Notice(t().highlightFailed(e instanceof Error ? e.message : String(e)), 8000);
		}
	}

	// ---------- the card ----------

	private closeCard(cm: EditorView) {
		closePicker();
		markClaims(cm, []);
		setCardHidden(cm, true);
		delete cm.dom.dataset.npClaim;
	}

	private reopenCard(cm: EditorView) {
		const at = cardState(cm);
		if (at) this.cards.get(at.el)?.keep();
		setCardHidden(cm, false);
	}

	private forgetCard(cm: EditorView) {
		const at = cardState(cm);
		if (at) this.cards.get(at.el)?.destroy();
		markClaims(cm, []);
	}

	/** Strips ==highlight== markers inside the selection, as one undoable edit. */
	private removeHighlights(editor: Editor) {
		const text = editor.getSelection();
		const cleaned = text.replace(/==([^=\n]+?)==/g, "$1");
		if (cleaned === text) {
			new Notice(t().noHighlights);
			return;
		}
		editor.replaceSelection(cleaned);
	}

	/** Inserts a sample passage and plays its correction; one Ctrl+Z removes both. */
	private async demo(editor: Editor) {
		const cm = cmOf(editor);
		if (!cm || isAnimating(cm)) return;
		const head = cm.state.selection.main.head;
		const line = cm.state.doc.lineAt(head);
		const at = line.to;
		const prefix = line.text ? "\n\n" : "";
		const original = prefix + t().demoOriginal;
		// Inserted outside history so the final edit in animateRevision restores an empty region on undo.
		cm.dispatch({ changes: { from: at, insert: original }, annotations: Transaction.addToHistory.of(false) });
		markPending(cm, at + prefix.length, at + original.length);
		await new Promise((r) => window.setTimeout(r, 1500));
		clearPending(cm);
		const hunks = applyPermanentMark(computeHunks(original, prefix + t().demoRevised), DEFAULT_PARAMS.mark);
		await animateRevision(cm, at, original, joinRevised(hunks), hunks, DEFAULT_PARAMS, this.settings.animate, "");
	}
}

function cmOf(editor: Editor): EditorView | undefined {
	// Obsidian's Editor wraps a CodeMirror 6 EditorView but doesn't type it.
	return (editor as unknown as { cm?: EditorView }).cm;
}

/** Position of `text` in `doc`, preferring the occurrence closest to `hint`; -1 if gone. */
function locate(doc: string, text: string, hint: number): number {
	if (doc.startsWith(text, hint)) return hint;
	let best = -1;
	for (let i = doc.indexOf(text); i >= 0; i = doc.indexOf(text, i + 1)) {
		if (best < 0 || Math.abs(i - hint) < Math.abs(best - hint)) best = i;
	}
	return best;
}

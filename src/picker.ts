// Choosing the model where the work happens: a button showing the model in use and how much of
// the plan is spent, and the panel it opens.

import { Scope, setIcon, setTooltip } from "obsidian";
import { harness, HARNESSES } from "./engines/registry";
import { onWindows } from "./engines/process";
import { EFFORTS, Effort, EngineId, HarnessInfo, UsageWindow } from "./engines/types";
import { recommendedModels } from "./catalog";
import { t } from "./i18n";
import type NoteProofreaderPlugin from "./main";

/** The fullest limit is the one that will stop the user first. */
const tightest = (usage: UsageWindow[]) => Math.max(0, ...usage.filter((u) => u.kind !== "model").map((u) => u.percent));

export function usageLabel(u: UsageWindow): string {
	if (u.kind === "session") return t().usageSession;
	if (u.kind === "week") return t().usageWeek;
	if (u.kind === "model") return t().usageModel(u.name ?? "");
	return u.minutes ? t().usageHours(Math.round(u.minutes / 60)) : t().usageOther;
}

function resetText(at: number | null): string {
	if (!at || at < Date.now()) return "";
	const date = new Date(at);
	const soon = at - Date.now() < 20 * 3600_000;
	return t().resets(date.toLocaleString(undefined, soon ? { hour: "numeric", minute: "2-digit" } : { weekday: "short", hour: "numeric", minute: "2-digit" }));
}

const level = (percent: number) => (percent >= 90 ? "is-critical" : percent >= 75 ? "is-high" : "");

/** One bar per limit: how much is used, and when it resets. */
export function drawUsage(parent: HTMLElement, usage: UsageWindow[]) {
	const list = parent.createDiv({ cls: "np-usage" });
	for (const u of usage) {
		const row = list.createDiv({ cls: `np-usage-row ${level(u.percent)}` });
		row.createSpan({ cls: "np-usage-label", text: usageLabel(u) });
		const bar = row.createDiv({ cls: "np-usage-bar", attr: { role: "meter", "aria-label": usageLabel(u), "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": Math.round(u.percent) } });
		bar.createDiv().style.width = `${Math.min(100, u.percent)}%`;
		row.createSpan({ cls: "np-usage-percent", text: t().used(Math.round(u.percent)) });
		row.createSpan({ cls: "np-usage-reset", text: resetText(u.resetsAt) });
	}
}

/** The model button. Follows changes until the returned function is called. */
export function modelButton(plugin: NoteProofreaderPlugin, parent: HTMLElement, action?: () => { label: string; run: () => void }): () => void {
	const button = parent.createEl("button", { cls: "np-model-button", attr: { type: "button", "aria-haspopup": "dialog" } });
	const draw = () => {
		const c = plugin.choice();
		button.empty();
		const usage = c.engine === "api" ? [] : plugin.registry.get(c.engine).usage;
		if (usage.length) {
			const ring = button.createSpan({ cls: `np-ring ${level(tightest(usage))}` });
			ring.style.setProperty("--np-used", `${Math.min(100, tightest(usage))}%`);
		}
		button.createSpan({ cls: "np-model-name", text: c.modelLabel });
		if (c.effort) button.createSpan({ cls: "np-model-effort", text: t().effortName[c.effort] });
		const lines = [`${c.engineName} · ${c.modelLabel}`, ...usage.map((u) => `${usageLabel(u)}: ${t().used(Math.round(u.percent))}`)];
		setTooltip(button, lines.join("\n"));
		button.setAttribute("aria-label", `${t().changeModel}: ${lines.join(", ")}`);
	};
	draw();
	button.addEventListener("click", () => openPicker(plugin, button, action?.()));
	return plugin.onChoiceChange(draw);
}

let closeOpen: (() => void) | null = null;

export function openPicker(plugin: NoteProofreaderPlugin, anchor: HTMLElement, action?: { label: string; run: () => void }) {
	if (closeOpen) {
		closeOpen();
		return;
	}
	const doc = anchor.ownerDocument;
	const win = doc.defaultView!;
	const panel = doc.body.createDiv({ cls: "np-picker", attr: { role: "dialog", "aria-label": t().changeModel } });
	let tab: EngineId = plugin.choice().engine;
	let showAll = false;

	const place = () => {
		const a = anchor.getBoundingClientRect();
		const { offsetWidth: w, offsetHeight: h } = panel;
		// Line up with whichever side of the button leaves the panel over less of the page.
		const start = a.left < win.innerWidth / 2 && a.left + w <= win.innerWidth - 8 ? a.left : a.right - w;
		const left = Math.max(8, Math.min(start, win.innerWidth - w - 8));
		const below = a.bottom + 6 + h <= win.innerHeight - 8;
		const above = a.top - h - 6 >= 8;
		const top = below ? a.bottom + 6 : above ? a.top - h - 6 : Math.max(8, win.innerHeight - h - 8);
		panel.style.left = `${left}px`;
		panel.style.top = `${top}px`;
	};

	const draw = () => {
		const focused = (doc.activeElement as HTMLElement | null)?.dataset.key;
		panel.empty();
		const tabs = panel.createDiv({ cls: "np-tabs", attr: { role: "tablist" } });
		const engines: Array<[EngineId, string]> = [...HARNESSES.map((h): [EngineId, string] => [h.id, h.name]), ["api", t().engineApi]];
		for (const [id, name] of engines) {
			const b = tabs.createEl("button", { text: name, cls: id === tab ? "is-active" : "", attr: { type: "button", role: "tab", "aria-selected": String(id === tab), "data-key": `tab-${id}` } });
			b.addEventListener("click", () => {
				tab = id;
				showAll = false;
				draw();
			});
		}
		if (tab === "api") drawApi();
		else drawHarness(plugin.registry.get(tab));
		if (action) {
			const b = panel.createDiv({ cls: "np-picker-foot" }).createEl("button", { text: action.label, cls: "mod-cta", attr: { type: "button", "data-key": "action" } });
			b.addEventListener("click", () => {
				close();
				action.run();
			});
		}
		if (focused) panel.querySelector<HTMLElement>(`[data-key="${CSS.escape(focused)}"]`)?.focus();
		place();
	};

	const drawModels = (models: Array<{ id: string; label: string; desc?: string }>, current: string, pick: (id: string) => void) => {
		const list = panel.createDiv({ cls: "np-models", attr: { role: "radiogroup", "aria-label": t().model } });
		const short = 5;
		// Always include the one in use, even when it's further down the list.
		const shown = showAll || models.length <= short + 1 ? models : models.filter((m, i) => i < short || m.id === current);
		for (const m of shown) {
			const on = m.id === current;
			const b = list.createEl("button", { cls: `np-model${on ? " is-active" : ""}`, attr: { type: "button", role: "radio", "aria-checked": String(on), "data-key": `model-${m.id}` } });
			b.createSpan({ cls: "np-model-label", text: m.label });
			if (m.desc) b.createSpan({ cls: "np-model-desc", text: m.desc });
			b.addEventListener("click", () => pick(m.id));
		}
		if (shown.length < models.length) {
			const more = list.createEl("button", { cls: "np-model np-more", text: t().moreModels(models.length - shown.length), attr: { type: "button", "data-key": "more" } });
			more.addEventListener("click", () => {
				showAll = true;
				draw();
			});
		}
	};

	const drawEfforts = (efforts: Effort[], current: Effort | null, pick: (e: Effort) => void) => {
		if (!efforts.length) return;
		const row = panel.createDiv({ cls: "np-effort" });
		row.createSpan({ cls: "np-effort-label", text: t().effort });
		const group = row.createDiv({ cls: "np-effort-steps", attr: { role: "radiogroup", "aria-label": t().effort } });
		const at = efforts.indexOf(current ?? efforts[0]);
		efforts.forEach((e, i) => {
			const b = group.createEl("button", { cls: `${i <= at ? "is-filled" : ""} ${i === at ? "is-active" : ""}`, text: t().effortName[e], attr: { type: "button", role: "radio", "aria-checked": String(i === at), "data-key": `effort-${e}` } });
			b.addEventListener("click", () => pick(e));
		});
	};

	const drawHarness = (info: HarnessInfo) => {
		const h = harness(info.id);
		const c = plugin.choice();
		if (info.status !== "ready") {
			const box = panel.createDiv({ cls: "np-picker-note" });
			drawConnection(plugin, box, info);
			return;
		}
		const using = c.engine === info.id;
		if (info.plan) panel.createDiv({ cls: "np-plan", text: info.plan });
		if (info.usage.length) drawUsage(panel, info.usage);
		drawModels(info.models, using ? c.model : "", (id) => void plugin.choose({ engine: h.id, model: id }));
		if (using) {
			const model = info.models.find((m) => m.id === c.model);
			drawEfforts(model?.efforts ?? [], c.effort, (effort) => void plugin.choose({ engine: h.id, effort }));
		}
	};

	const drawApi = () => {
		const s = plugin.settings;
		const c = plugin.choice();
		const catalog = plugin.catalog.load();
		const note = panel.createDiv({ cls: "np-plan" });
		note.setText(plugin.hasApiKey() ? plugin.apiName() : t().apiNoKey);
		const listed = catalog?.status === "ok" ? catalog.models : recommendedModels(s);
		const current = s.provider === "anthropic" ? s.model : s.openaiModel;
		const models = current && !listed.some((m) => m.id === current) ? [{ id: current, label: current }, ...listed] : listed;
		if (plugin.hasApiKey()) {
			drawModels(models, c.engine === "api" ? c.model : "", (id) => void plugin.choose({ engine: "api", model: id }));
			if (c.engine === "api" && s.provider === "anthropic" && !s.model.includes("haiku")) drawEfforts(EFFORTS, c.effort, (effort) => void plugin.choose({ engine: "api", effort }));
		}
		const b = panel.createEl("button", { cls: "np-model np-more", text: t().openSettings, attr: { type: "button", "data-key": "settings" } });
		b.addEventListener("click", () => {
			close();
			plugin.openSettings();
		});
	};

	const outside = (e: Event) => {
		if (!panel.contains(e.target as Node) && !anchor.contains(e.target as Node)) close();
	};
	// Its own scope, so Escape closes the panel and not the window it was opened from.
	const scope = new Scope();
	scope.register([], "Escape", () => {
		close();
		anchor.focus();
		return false;
	});
	const stops = [plugin.onChoiceChange(draw), plugin.catalog.onChange(draw)];
	const close = () => {
		closeOpen = null;
		stops.forEach((s) => s());
		doc.removeEventListener("mousedown", outside, true);
		plugin.app.keymap.popScope(scope);
		panel.remove();
	};
	closeOpen = close;
	doc.addEventListener("mousedown", outside, true);
	plugin.app.keymap.pushScope(scope);
	panel.addEventListener("mousedown", (e) => e.stopPropagation());
	draw();
	panel.querySelector<HTMLElement>(".np-model.is-active, .np-tabs .is-active")?.focus({ preventScroll: true });
	void plugin.registry.refreshIfStale();
}

export const closePicker = () => closeOpen?.();

/** A terminal command with a button to copy it. */
function commandRow(parent: HTMLElement, command: string) {
	const row = parent.createDiv({ cls: "np-command" });
	row.createEl("code", { text: command });
	const copy = row.createEl("button", { cls: "clickable-icon", attr: { type: "button", "aria-label": t().copy } });
	setIcon(copy, "copy");
	copy.addEventListener("click", () => {
		void navigator.clipboard.writeText(command);
		setIcon(copy, "check");
	});
}

/** Why an app can't be used yet, and the one thing to do about it. */
export function drawConnection(plugin: NoteProofreaderPlugin, parent: HTMLElement, info: HarnessInfo) {
	const h = harness(info.id);
	if (info.status === "unknown" || info.status === "checking") {
		parent.createDiv({ cls: "np-muted", text: t().looking(h.name) });
		return;
	}
	// Setting up means leaving for a terminal or browser, so look again when the user returns to
	// this window (the settings can be in one of their own). A redraw listens afresh.
	window.setTimeout(() => parent.win.addEventListener("focus", () => parent.isConnected && void plugin.registry.refresh(), { once: true }), 0);
	if (info.status === "missing") {
		parent.createDiv({ text: t().notInstalled(h.name) });
		commandRow(parent, h.installCommand(onWindows()));
		parent.createEl("a", { text: t().howToInstall, href: h.installURL, attr: { target: "_blank", rel: "noopener" } });
	} else if (info.status === "signed-out") {
		parent.createDiv({ text: t().signedOut(h.name) });
		const b = parent.createEl("button", { cls: "mod-cta", text: t().signIn(h.name), attr: { type: "button" } });
		b.addEventListener("click", () => {
			b.disabled = true;
			b.setText(t().signingIn);
			void h.signIn(info.path).then(() => plugin.registry.refresh());
		});
		// For when the browser can't hand the sign-in back by itself.
		parent.createDiv({ cls: "np-muted", text: t().orInTerminal });
		commandRow(parent, h.signInCommand);
	} else {
		parent.createDiv({ text: t().appFailed(h.name) });
		if (info.error) parent.createDiv({ cls: "np-muted", text: info.error });
	}
	const again = parent.createEl("button", { text: t().lookAgain, attr: { type: "button" } });
	again.addEventListener("click", () => void plugin.registry.refresh());
}

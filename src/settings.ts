import { App, Notice, PluginSettingTab, SecretComponent, setIcon, Setting, TextAreaComponent } from "obsidian";
import type { SettingDefinition, SettingDefinitionItem } from "obsidian";
import { t } from "./i18n";
import { recommendedModels } from "./catalog";
import { harness, HARNESSES } from "./engines/registry";
import { EFFORTS, Effort, EngineId, HarnessId } from "./engines/types";
import { drawConnection, drawUsage } from "./picker";
import { DEFAULT_RULES } from "./prompt";
import type NoteProofreaderPlugin from "./main";

export type Provider = "anthropic" | "openai";

/** How ==highlights== (and the waiting shimmer) look. */
export type HighlightColor = "gray" | "blue" | "theme";

export interface ProofreaderSettings {
	/** What does the checking; "" until the user picks, which uses the first thing that works. */
	engine: EngineId | "";
	/** Per installed app: the model and effort last chosen. */
	appModels: Partial<Record<HarnessId, string>>;
	appEfforts: Partial<Record<HarnessId, Effort>>;
	/** Per installed app: where it is, when the plugin can't find it. */
	appPaths: Partial<Record<HarnessId, string>>;
	/** Check claims against sources on the web instead of what the model remembers. */
	findSources: boolean;
	/** Show the figures and tables that sources are cited for. */
	figures: boolean;
	/** Draw charts of numbers found in the sources. */
	charts: boolean;
	/** Experimental: show the quote inside PDFs and offer a copy with it highlighted. */
	pdfHighlights: boolean;
	/** Vault folder for highlighted PDFs. */
	pdfFolder: string;
	/** API key route: which kind of API. */
	provider: Provider;
	/**
	 * IDs of secrets in Obsidian's keychain holding the API keys, one per provider: "anthropic",
	 * or an OpenAI-compatible preset ("deepseek", "gemini", "openrouter", "custom").
	 */
	keySecrets: Record<string, string>;
	/** Anthropic: custom base URL (empty = official). */
	baseURL: string;
	/** Anthropic model. */
	model: string;
	/** OpenAI-compatible endpoint (chat/completions is appended) and model. */
	openaiBaseURL: string;
	openaiModel: string;
	/** Effort for the Claude API. */
	effort: Effort;
	useFallbacks: boolean;
	contextChars: number;
	doubleAlt: boolean;
	doubleAltMs: number;
	animate: boolean;
	highlightColor: HighlightColor;
	/** Whether the feedback card hides by itself; off = it stays until closed with ×. */
	feedbackAutoHide: boolean;
	/** With auto-hide on: how long the card stays, seconds. */
	feedbackSeconds: number;
	/** Last "extra requirements" text, pre-filled next time. */
	lastExtra: string;
	/** The user's own review rules replacing the built-in prompt; empty = built-in. */
	customPrompt: string;
	/** Keep a device-wide copy of the settings and keys that new vaults start from (see shared.ts). */
	shareAcrossVaults: boolean;
}

export const DEFAULT_SETTINGS: ProofreaderSettings = {
	engine: "",
	appModels: {},
	appEfforts: {},
	appPaths: {},
	findSources: true,
	figures: true,
	charts: true,
	pdfHighlights: true,
	pdfFolder: "Veritas sources",
	provider: "openai",
	keySecrets: {},
	baseURL: "",
	model: "claude-opus-5",
	openaiBaseURL: "https://api.deepseek.com",
	openaiModel: "deepseek-flash",
	effort: "high",
	useFallbacks: true,
	contextChars: 20000,
	doubleAlt: true,
	doubleAltMs: 300,
	animate: true,
	highlightColor: "gray",
	feedbackAutoHide: true,
	feedbackSeconds: 20,
	lastExtra: "",
	customPrompt: "",
	shareAcrossVaults: true,
};

/** Ready-made OpenAI-compatible endpoints. Base URL + a cheap default model. */
export const OPENAI_PRESETS: Record<string, { name: string; baseURL: string; model: string; hint: () => string }> = {
	deepseek: {
		name: "DeepSeek",
		baseURL: "https://api.deepseek.com",
		model: "deepseek-flash",
		hint: () => t().presetDeepseek,
	},
	gemini: {
		name: "Google Gemini",
		baseURL: "https://generativelanguage.googleapis.com/v1beta/openai",
		model: "gemini-2.5-flash-lite",
		hint: () => t().presetGemini,
	},
	openrouter: {
		name: "OpenRouter",
		baseURL: "https://openrouter.ai/api/v1",
		model: "openrouter/free",
		hint: () => t().presetOpenRouter,
	},
	custom: { name: "Custom…", baseURL: "", model: "", hint: () => t().presetCustom },
};

/** Which preset the current OpenAI-compatible base URL matches, or "custom". */
export function presetOf(s: ProofreaderSettings): string {
	return Object.entries(OPENAI_PRESETS).find(([id, p]) => id !== "custom" && p.baseURL === s.openaiBaseURL)?.[0] ?? "custom";
}

/** Which key the current provider uses: "anthropic", or the OpenAI-compatible preset's id. */
export function keySlot(s: ProofreaderSettings): string {
	return s.provider === "anthropic" ? "anthropic" : presetOf(s);
}

/** Secret ID of the current provider's API key ("" when none is set). */
export function keySecretOf(s: ProofreaderSettings): string {
	return s.keySecrets[keySlot(s)] ?? "";
}

/** The API provider's name as shown to the user. */
export function apiProviderName(s: ProofreaderSettings): string {
	if (s.provider === "anthropic") return "Claude API";
	const preset = presetOf(s);
	return preset === "custom" ? t().customEndpoint : OPENAI_PRESETS[preset].name;
}

/** Dropdown value that switches the model row to a free-text field. */
const CUSTOM_MODEL = "__custom__";

export class ProofreaderSettingTab extends PluginSettingTab {
	/** The model row shows a free-text field instead of the list. */
	private typingModelId = false;

	constructor(
		app: App,
		private plugin: NoteProofreaderPlugin,
	) {
		super(app, plugin);
		// Follow apps as they answer, model lists as they arrive, and a model picked elsewhere,
		// but not while someone is typing in a field that a redraw would replace.
		const redraw = () => {
			const typing = this.containerEl.ownerDocument.activeElement;
			if (!(typing?.matches("input[type=text], textarea") && this.containerEl.contains(typing))) this.update();
		};
		plugin.register(plugin.onChoiceChange(redraw));
		plugin.register(plugin.catalog.onChange(redraw));
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		const s = this.plugin.settings;
		const engine = this.plugin.choice().engine;
		const api = () => engine === "api";

		return [
			{
				type: "group",
				heading: t().hEngine,
				cls: "np-engines",
				items: [
					...HARNESSES.map((h) => ({ name: h.name, aliases: ["subscription", "login", "usage"], render: (setting: Setting) => this.renderApp(setting, h.id) })),
					{ name: t().engineApi, desc: t().engineApiDesc, render: (setting) => this.renderApiEngine(setting) },
				],
			},
			{
				type: "group",
				heading: t().hModel(api() ? apiProviderName(s) : harness(engine as HarnessId).name),
				items: [
					...(api() ? this.apiRows() : [{ name: t().model, render: (setting: Setting) => this.renderAppModel(setting, engine as HarnessId) }]),
					{ name: t().effort, desc: t().effortDesc, visible: () => !api() || (s.provider === "anthropic" && !s.model.includes("haiku")), render: (setting) => this.renderEffort(setting) },
				],
			},
			{
				type: "group",
				heading: t().hSources,
				items: [
					{ name: t().findSources, desc: api() ? t().findSourcesApi : t().findSourcesDesc, control: { type: "toggle", key: "findSources" } },
					{ name: t().figures, desc: t().figuresDesc, visible: () => s.findSources, control: { type: "toggle", key: "figures" } },
					{ name: t().charts, desc: t().chartsDesc, visible: () => s.findSources, control: { type: "toggle", key: "charts" } },
					{
						name: t().pdfHighlights,
						desc: t().pdfHighlightsDesc,
						visible: () => s.findSources,
						render: (setting) => {
							setting.nameEl.createSpan({ cls: "np-badge", text: t().experimental });
							setting.addToggle((toggle) => toggle.setValue(s.pdfHighlights).onChange((v) => void this.setControlValue("pdfHighlights", v)));
						},
					},
					{ name: t().pdfFolder, visible: () => s.findSources && s.pdfHighlights, control: { type: "text", key: "pdfFolder", placeholder: DEFAULT_SETTINGS.pdfFolder } },
				],
			},
			{
				type: "group",
				heading: t().hTrigger,
				items: [
					{ name: t().doubleAlt, desc: t().doubleAltDesc, control: { type: "toggle", key: "doubleAlt" } },
					{ name: t().highlight, desc: t().highlightDesc, control: { type: "dropdown", key: "highlightColor", options: { gray: t().hlGray, blue: t().hlBlue, theme: t().hlTheme } } },
					{ name: t().animate, desc: t().animateDesc, control: { type: "toggle", key: "animate" } },
					{ name: t().feedbackAutoHide, desc: t().feedbackAutoHideDesc, control: { type: "toggle", key: "feedbackAutoHide" } },
					{ name: t().feedbackTime, visible: () => s.feedbackAutoHide, control: { type: "slider", key: "feedbackSeconds", min: 5, max: 60, step: 5, displayFormat: (v) => t().seconds(v) } },
				],
			},
			{
				type: "page",
				name: t().customPrompt,
				desc: t().customPromptShort,
				displayValue: () => (s.customPrompt.trim() ? t().customPromptOwn : t().customPromptBuiltIn),
				items: [{ name: t().customPrompt, desc: t().customPromptDesc, render: (setting) => this.renderCustomPrompt(setting) }],
			},
			{
				type: "page",
				name: t().hAdvanced,
				desc: t().hAdvancedDesc,
				items: [
					{
						name: t().context,
						desc: t().contextDesc,
						control: { type: "number", key: "contextChars", min: 0, step: 1000, validate: (v) => (Number.isFinite(v) && v >= 0 ? undefined : t().contextInvalid) },
					},
					{ name: t().doubleAltMs, control: { type: "slider", key: "doubleAltMs", min: 150, max: 600, step: 25 } },
					{ name: t().shareAcrossVaults, desc: t().shareAcrossVaultsDesc, control: { type: "toggle", key: "shareAcrossVaults" } },
					...HARNESSES.map((h) => ({ name: t().appPath(h.name), desc: t().appPathDesc, control: { type: "text" as const, key: `path:${h.id}`, placeholder: this.plugin.registry.get(h.id).path || t().appPathAuto } })),
					{ name: t().fallbacks, desc: t().fallbacksDesc, control: { type: "toggle", key: "useFallbacks" } },
					{ name: t().customApi, desc: t().customApiDesc, control: { type: "text", key: "baseURL", placeholder: "https://api.anthropic.com" } },
				],
			},
		];
	}

	/** Provider, key and model, in the order they're filled in. */
	private apiRows(): SettingDefinition[] {
		const s = this.plugin.settings;
		const presets = Object.entries(OPENAI_PRESETS).filter(([id]) => id !== "custom");
		return [
			{
				name: t().provider,
				desc: s.provider === "anthropic" ? t().claudeApiHint : OPENAI_PRESETS[presetOf(s)].hint(),
				control: {
					type: "dropdown",
					key: "apiProvider",
					options: { ...Object.fromEntries(presets.map(([id, p]) => [id, p.name])), anthropic: "Claude API", custom: t().customEndpoint },
				},
			},
			{
				name: t().endpoint,
				desc: t().endpointDesc,
				visible: () => s.provider === "openai" && presetOf(s) === "custom",
				control: { type: "text", key: "openaiBaseURL", placeholder: "https://api.example.com/v1" },
			},
			{ name: "API key", desc: t().keyDesc(apiProviderName(s)), render: (setting) => this.renderKey(setting) },
			{ name: t().model, render: (setting) => this.renderApiModel(setting) },
		];
	}

	// ---------- what does the checking ----------

	private useButton(setting: Setting, id: EngineId, ready: boolean) {
		const using = ready && this.plugin.choice().engine === id;
		setting.settingEl.addClass("np-engine");
		setting.settingEl.toggleClass("is-active", using);
		if (using) {
			const mark = setting.controlEl.createSpan({ cls: "np-in-use" });
			setIcon(mark.createSpan(), "check");
			mark.createSpan({ text: t().inUse });
		} else if (ready) {
			setting.addButton((b) => b.setButtonText(t().use).onClick(() => void this.plugin.choose({ engine: id })));
		}
	}

	/** An installed app: its plan and usage, or what's needed to use it. */
	private renderApp(setting: Setting, id: HarnessId) {
		const info = this.plugin.registry.get(id);
		const ready = info.status === "ready";
		setting.descEl.empty();
		if (ready) {
			setting.descEl.createDiv({ text: [info.plan, t().modelCount(info.models.length)].filter(Boolean).join(" · ") });
			if (info.usage.length) drawUsage(setting.descEl, info.usage);
		} else drawConnection(this.plugin, setting.descEl, info);
		this.useButton(setting, id, ready);
	}

	private renderApiEngine(setting: Setting) {
		if (this.plugin.hasApiKey()) setting.setDesc(t().engineApiReady(apiProviderName(this.plugin.settings)));
		this.useButton(setting, "api", true);
	}

	// ---------- models ----------

	private renderAppModel(setting: Setting, id: HarnessId) {
		const { models } = this.plugin.registry.get(id);
		const c = this.plugin.choice();
		const current = models.find((m) => m.id === c.model);
		setting.setDesc(current?.desc || t().appModelDesc(harness(id).name));
		const options: Record<string, string> = {};
		if (c.model && !current) options[c.model] = c.modelLabel;
		for (const m of models) options[m.id] = m.label;
		setting.addDropdown((d) =>
			d
				.addOptions(options)
				.setValue(c.model)
				.setDisabled(!models.length)
				.onChange((v) => void this.plugin.choose({ engine: id, model: v })),
		);
	}

	private renderEffort(setting: Setting) {
		const c = this.plugin.choice();
		const efforts = c.engine === "api" ? EFFORTS : (this.plugin.registry.get(c.engine).models.find((m) => m.id === c.model)?.efforts ?? []);
		if (!efforts.length) {
			setting.setDesc(t().noEffort);
			return;
		}
		setting.addDropdown((d) =>
			d
				.addOptions(Object.fromEntries(efforts.map((e) => [e, t().effortName[e]])))
				.setValue(c.effort ?? efforts[0])
				.onChange((v) => void this.plugin.choose({ engine: c.engine, effort: v as Effort })),
		);
	}

	private renderKey(setting: Setting) {
		const s = this.plugin.settings;
		setting.addComponent((el) =>
			new SecretComponent(this.app, el).setValue(keySecretOf(s)).onChange(async (v) => {
				// Each provider keeps its own key, so switching providers switches keys.
				s.keySecrets = { ...s.keySecrets, [keySlot(s)]: v };
				await this.plugin.saveSettings();
				// A new key may unlock the provider's model list.
				this.update();
			}),
		);
		if (!keySecretOf(s)) return;
		setting.addButton((b) =>
			b.setButtonText(t().testKey).onClick(async () => {
				b.setDisabled(true).setButtonText(t().testing);
				const problem = await this.plugin.testApi();
				b.setDisabled(false).setButtonText(problem ? t().testKey : t().testOk);
				if (problem) new Notice(problem, 8000);
			}),
		);
	}

	/**
	 * The API model row: a dropdown of the models the provider lists for this key, or recommended
	 * ones before there is a key. "Custom…" switches to typing an ID; a button reloads the list.
	 */
	private renderApiModel(setting: Setting) {
		const s = this.plugin.settings;
		const claude = s.provider === "anthropic";
		const current = claude ? s.model : s.openaiModel;
		const save = (v: string) => this.plugin.choose({ engine: "api", model: v || (claude ? DEFAULT_SETTINGS.model : "") });
		const c = this.plugin.catalog.load();
		let desc: string;
		if (!c) desc = t().modelsNeedKey;
		else if (c.status === "loading") desc = t().modelsLoading;
		else if (c.status === "error") desc = t().modelsFailed(c.error ?? "");
		else desc = t().modelsFound(c.models.length);
		setting.setDesc(desc);

		const listed = c?.status === "ok" ? c.models : recommendedModels(s);
		if (listed.length && !this.typingModelId) {
			const options: Record<string, string> = {};
			if (current && !listed.some((m) => m.id === current)) options[current] = t().modelCurrent(current);
			for (const m of listed) options[m.id] = m.label;
			options[CUSTOM_MODEL] = t().modelCustom;
			setting.addDropdown((d) =>
				d
					.addOptions(options)
					.setValue(current || listed[0].id)
					.onChange(async (v) => {
						if (v === CUSTOM_MODEL) this.typingModelId = true;
						else await save(v);
						this.update();
					}),
			);
		} else {
			setting.addText((text) =>
				text
					.setPlaceholder(claude ? DEFAULT_SETTINGS.model : OPENAI_PRESETS[presetOf(s)].model || "model-id")
					.setValue(current)
					.onChange(async (v) => save(v.trim())),
			);
		}
		setting.addExtraButton((b) =>
			b
				.setIcon("refresh-cw")
				.setTooltip(t().modelsRefresh)
				.onClick(() => {
					this.typingModelId = false;
					this.plugin.catalog.load(true);
					this.update();
				}),
		);
	}

	/**
	 * The custom prompt: a full-width editor. Empty means the built-in prompt; the buttons load
	 * the built-in rules for editing, or clear back to them.
	 */
	private renderCustomPrompt(setting: Setting) {
		const s = this.plugin.settings;
		setting.settingEl.addClass("np-prompt-setting");
		let area: TextAreaComponent | null = null;
		const set = async (v: string) => {
			s.customPrompt = v;
			await this.plugin.saveSettings();
		};
		setting.addTextArea((text) => {
			area = text;
			text.inputEl.rows = 18;
			text.setPlaceholder(t().customPromptPlaceholder).setValue(s.customPrompt).onChange(set);
		});
		setting.addExtraButton((b) =>
			b
				.setIcon("file-text")
				.setTooltip(t().customPromptLoad)
				.onClick(() => {
					area?.setValue(DEFAULT_RULES);
					void set(DEFAULT_RULES);
				}),
		);
		setting.addExtraButton((b) =>
			b
				.setIcon("rotate-ccw")
				.setTooltip(t().customPromptReset)
				.onClick(() => {
					area?.setValue("");
					void set("");
				}),
		);
	}

	// ---------- stored values ----------

	getControlValue(key: string): unknown {
		const s = this.plugin.settings;
		if (key === "apiProvider") return keySlot(s);
		if (key.startsWith("path:")) return s.appPaths[key.slice(5) as HarnessId] ?? "";
		return (s as unknown as Record<string, unknown>)[key];
	}

	async setControlValue(key: string, value: unknown): Promise<void> {
		const s = this.plugin.settings;
		if (key === "shareAcrossVaults") return this.plugin.setShareAcrossVaults(value === true);
		if (key.startsWith("path:")) {
			s.appPaths = { ...s.appPaths, [key.slice(5)]: String(value).trim() };
			await this.plugin.saveSettings();
			return this.plugin.registry.refresh();
		}
		// Some choices reveal or hide other rows, so the tab re-reads its definitions afterwards.
		let rebuild = false;
		if (key === "apiProvider") {
			s.provider = value === "anthropic" ? "anthropic" : "openai";
			if (value !== "anthropic") {
				const preset = OPENAI_PRESETS[String(value)];
				s.openaiBaseURL = preset.baseURL;
				if (preset.model) s.openaiModel = preset.model;
			}
			this.typingModelId = false;
			rebuild = true;
		} else {
			let v = value;
			if (typeof v === "string") v = v.trim();
			if (key === "openaiBaseURL" && typeof v === "string") v = v.replace(/\/+$/, "");
			(s as unknown as Record<string, unknown>)[key] = v;
			rebuild = key === "findSources" || key === "pdfHighlights" || key === "feedbackAutoHide";
		}
		await this.plugin.saveSettings();
		if (key === "highlightColor") this.plugin.applyHighlightColor();
		this.plugin.choiceChanged();
		if (rebuild) this.update();
	}
}

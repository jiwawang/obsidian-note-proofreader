import { Modal, Setting } from "obsidian";
import { t } from "./i18n";
import type NoteProofreaderPlugin from "./main";
import { closePicker, modelButton } from "./picker";

/** A figure at full size. */
export class PictureModal extends Modal {
	constructor(
		plugin: NoteProofreaderPlugin,
		private picture: HTMLElement,
		private caption: string,
	) {
		super(plugin.app);
	}

	onOpen() {
		this.modalEl.addClass("np-picture-modal");
		this.setTitle(this.caption);
		const copy = this.picture.cloneNode(true) as HTMLElement;
		// Cloning a canvas leaves its pixels behind.
		if (copy.instanceOf(HTMLCanvasElement)) copy.getContext("2d")!.drawImage(this.picture as HTMLCanvasElement, 0, 0);
		this.contentEl.append(copy);
	}
}

/** Asks how to check this passage: extra instructions, sources or not, and which model. Resolves with the instructions, or null if dismissed. */
export class CheckModal extends Modal {
	private value: string;
	private submitted = false;
	private resolve!: (v: string | null) => void;
	private release = () => {};

	constructor(
		private plugin: NoteProofreaderPlugin,
		private passage: string,
	) {
		super(plugin.app);
		this.value = plugin.settings.lastExtra;
	}

	ask(): Promise<string | null> {
		return new Promise((resolve) => {
			this.resolve = resolve;
			this.open();
		});
	}

	onOpen() {
		const { contentEl, plugin } = this;
		this.modalEl.addClass("np-check-modal");
		this.setTitle(t().modalTitle);
		contentEl.createEl("blockquote", { cls: "np-check-passage", text: this.passage.trim().replace(/==([^=\n]+?)==/g, "$1") });

		const input = contentEl.createEl("textarea", { cls: "np-check-input", attr: { "aria-label": t().modalHint } });
		input.rows = 3;
		input.placeholder = t().modalPlaceholder;
		input.value = this.value;
		input.addEventListener("input", () => (this.value = input.value));
		input.addEventListener("keydown", (e) => {
			if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
				e.preventDefault();
				this.submit();
			}
		});

		new Setting(contentEl)
			.setName(t().findSources)
			.setDesc(t().findSourcesShort)
			.addToggle((toggle) =>
				toggle.setValue(plugin.settings.findSources).onChange(async (v) => {
					plugin.settings.findSources = v;
					await plugin.saveSettings();
				}),
			);

		const foot = contentEl.createDiv({ cls: "np-check-foot" });
		this.release = modelButton(plugin, foot);
		const start = foot.createEl("button", { cls: "mod-cta", text: t().start, attr: { type: "button" } });
		start.addEventListener("click", () => this.submit());

		window.setTimeout(() => {
			input.focus();
			input.select();
		}, 0);
	}

	private submit() {
		this.submitted = true;
		this.close();
	}

	onClose() {
		closePicker();
		this.release();
		this.contentEl.empty();
		this.resolve(this.submitted ? this.value : null);
	}
}

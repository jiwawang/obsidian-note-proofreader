// Copies the current build into every Obsidian vault on this computer and turns the plugin on.
// Obsidian keeps plugins per vault, so this is how to keep them all on one version.
//   npm run build && node scripts/install-to-vaults.mjs
// Settings (data.json) are never touched. Replaced versions go to the backup folder printed at the end.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ID = "note-proofreader";
const FILES = ["main.js", "manifest.json", "styles.css"];
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

const config = {
	win32: path.join(process.env.APPDATA ?? "", "obsidian"),
	darwin: path.join(os.homedir(), "Library", "Application Support", "obsidian"),
	linux: path.join(os.homedir(), ".config", "obsidian"),
}[process.platform];
const backup = path.join(root, "..", `${ID}-backups`, new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19));
const { version } = readJson(path.join(root, "manifest.json"));

for (const { path: vault, open } of Object.values(readJson(path.join(config, "obsidian.json")).vaults)) {
	if (!fs.existsSync(vault)) {
		console.log(`missing   ${vault}`);
		continue;
	}
	const settings = path.join(vault, ".obsidian");
	const plugin = path.join(settings, "plugins", ID);
	const before = fs.existsSync(path.join(plugin, "manifest.json")) ? readJson(path.join(plugin, "manifest.json")).version : "";
	if (before) {
		// Not cpSync, which crashes on non-ASCII paths on Windows.
		const keep = path.join(backup, path.relative(path.parse(vault).root, vault).split(path.sep).join("_"));
		fs.mkdirSync(keep, { recursive: true });
		for (const f of fs.readdirSync(plugin)) if (fs.statSync(path.join(plugin, f)).isFile()) fs.copyFileSync(path.join(plugin, f), path.join(keep, f));
	}
	fs.mkdirSync(plugin, { recursive: true });
	for (const f of FILES) fs.copyFileSync(path.join(root, f), path.join(plugin, f));

	const list = path.join(settings, "community-plugins.json");
	const enabled = fs.existsSync(list) ? readJson(list) : [];
	if (!enabled.includes(ID)) fs.writeFileSync(list, JSON.stringify([...enabled, ID], null, 2));
	console.log(`${(before || "new").padEnd(6)} -> ${version}  ${vault}${open ? "  (open: restart Obsidian to load it)" : ""}`);
}
if (fs.existsSync(backup)) console.log(`\nPrevious versions: ${backup}`);

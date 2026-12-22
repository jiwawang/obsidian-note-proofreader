<p align="center">
  <img src="https://raw.githubusercontent.com/jiwawang/obsidian-note-proofreader/main/docs/hero.svg" alt="Veritas Howler checks your notes against real sources, and marks the proof in yellow." width="100%">
</p>

Select a passage in your note and tap Alt twice. Veritas Howler looks up each fact, fixes only what is wrong, and shows you the exact sentence, table cell or figure that proves it. Your wording stays yours.

**No API key needed.** If you have a ChatGPT or Claude plan, it works with the Codex or Claude Code app on your computer. Free and open source, for Obsidian.

[Install](#install) · [How it works](#how-it-works) · [Your sign-in](#no-api-key-needed) · [Is this allowed?](#is-this-allowed) · [Privacy](#privacy) · [Contribute](#open-source) · [中文](#中文说明)

## See it work

<p align="center">
  <img src="https://raw.githubusercontent.com/jiwawang/obsidian-note-proofreader/main/docs/result.png" alt="A note with the year and a percentage corrected. Below it, a card shows the source: the quoted sentence and the matching row of Table 4, both marked in yellow." width="760">
</p>

The note had the wrong year and the wrong percentage. Both are fixed, with a condition the note had left out. A third claim is confirmed, and the opinion at the end is left alone. The yellow marks show where the paper says so.

## How it works

<p align="center">
  <img src="https://raw.githubusercontent.com/jiwawang/obsidian-note-proofreader/main/docs/how-it-works.svg" alt="One: find the claims. Two: read the sources. Three: the plugin opens each source itself and finds the quote. Four: fix only the errors." width="100%">
</p>

AI models sometimes invent quotes. So the plugin doesn't take their word for it: it opens every cited page itself and looks for the quote. **Yellow means the words are really there.** If they aren't, the card says so and warns you about any fix that relied on them.

You can watch each step as it happens:

<p align="center">
  <img src="https://raw.githubusercontent.com/jiwawang/obsidian-note-proofreader/main/docs/live.png" alt="A check in progress. Three claims are listed, and below them the searches made and pages read so far." width="760">
</p>

It also:

- **Highlights PDFs.** Saves a copy of the paper to your vault with the evidence marked, opened at the right page. *(Experimental)*
- **Shows figures and tables** from the source, with the cells that matter marked.
- **Draws a chart** when a source has numbers worth comparing, after finding every number on the page.

Prefer plain text? One button on the card hides the pictures, and each of these can be turned off.

A confirmed quote shows that a source says something, not that the source is right. For anything important, open it and read around the quote.

## No API key needed

<p align="center">
  <img src="https://raw.githubusercontent.com/jiwawang/obsidian-note-proofreader/main/docs/sign-in.svg" alt="On your computer, the plugin sends the passage to Claude Code or Codex. That app is signed in to your account and keeps the sign-in to itself." width="100%">
</p>

1. Install [Claude Code](https://code.claude.com/docs/en/setup) or [Codex](https://learn.chatgpt.com/docs/codex-cli), the official apps from Anthropic and OpenAI.
2. Sign in to that app with your own account.
3. Open the plugin's settings. It finds the app and shows your models and how much of your plan is left.

If something is missing, the settings show the next step. You can switch models at any time from the result card or the status bar.

|  | Codex | Claude Code | API key |
|---|---|---|---|
| **You need** | A ChatGPT plan | A Claude plan | A key from DeepSeek, Google Gemini, OpenRouter, Anthropic or another provider |
| **You pay** | Part of your plan | Part of your plan | Per use, to the provider |
| **It searches** | The whole web | The whole web | Wikipedia, arXiv and Europe PMC (whole web with Anthropic) |
| **Works on** | Computer | Computer | Computer and phone |

## Is this allowed?

As we read the published terms, yes. Here is exactly what happens, so you can judge for yourself.

- **You use your own app and your own plan.** The plugin starts the Claude Code or Codex you installed, unmodified, through interfaces their makers provide. Nothing is shared, pooled or resold.
- **The plugin has no Claude or ChatGPT login.** You sign in to Claude Code or Codex themselves. The plugin never sees or stores your password or token, and the usage it shows is what those apps report.
- **Anthropic** says that [third-party app usage draws from your subscription limits](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan). It does not allow other apps to [offer Claude.ai login or handle your credentials](https://code.claude.com/docs/en/legal-and-compliance), and this one doesn't.
- **OpenAI** documents the [Codex app server](https://developers.openai.com/codex/app-server) for building Codex into other tools, and allows its sign-in for local and open-source apps.

These terms can change, and your plan's own rules and limits apply. If they do change, API keys keep working. Veritas Howler is an independent project, not affiliated with or endorsed by Anthropic, OpenAI or Obsidian.

## Privacy

| What | Where it goes |
|---|---|
| The passage and the text around it (up to 20,000 characters, adjustable) | Only to the AI service you chose |
| Web searches based on your passage | The AI service, or Wikipedia, arXiv and Europe PMC with an API key |
| Downloads of the cited pages, PDFs and figures | Straight from those sites to your computer |
| Your sign-in to Claude Code or Codex | Stays in that app |
| Your API keys | Obsidian's secret storage, never in your vault files |
| Usage statistics | The plugin collects none |

**Outside your vault:** to work with Claude Code or Codex, the plugin looks for them in the usual install folders and runs them in an empty temporary folder. For a check they can search the web, but they get no access to your files, vault or terminal, and your own add-ons for them are switched off. If your computer has an `ANTHROPIC_API_KEY` set, it isn't passed to Claude Code, so checks use your plan and don't bill that key.

**Between vaults:** the plugin keeps one copy of its settings and keys on your device, so a new vault is ready at once. Keys are encrypted by your system where possible. The copy never leaves the device, and you can turn it off under Advanced.

## Use it

| To | Do this |
|---|---|
| Check a passage | Select it and tap **Alt** twice (**Option ⌥** on Mac) |
| Choose the model or add instructions first | Right-click → **Veritas Howler → Check facts…** |
| Undo everything | **Ctrl/Cmd+Z**, once |
| Bring back the last result | Command palette → **Show the last result again** |
| Remove the gray highlights | Right-click → **Veritas Howler → Remove highlights** |

In the settings you can also turn off web sources for quicker checks from the model's memory, write your own checking rules, and change the animation and colours. The plugin speaks English and Chinese, following Obsidian's language.

## Install

In Obsidian: **Settings → Community plugins → Browse**, search for **Veritas Howler**, then **Install** and **Enable**. Updates arrive in the same place.

Needs Obsidian 1.13 or later. On a phone or tablet, use an API key.

<details>
<summary>Other ways to install</summary>

- **BRAT:** add `jiwawang/obsidian-note-proofreader` as a beta plugin.
- **By hand:** put `main.js`, `manifest.json` and `styles.css` from [Releases](https://github.com/jiwawang/obsidian-note-proofreader/releases) into `<vault>/.obsidian/plugins/note-proofreader/`.

Each release is built by GitHub from the public code and carries a [build attestation](https://github.com/jiwawang/obsidian-note-proofreader/attestations), so you can check that the file you run came from this repository.

</details>

## Open source

All of the code is here, under the [MIT License](LICENSE). Read it, change it, or help improve it:

- **Found a mistake or have an idea?** [Open an issue](https://github.com/jiwawang/obsidian-note-proofreader/issues). A passage that was checked wrongly is especially useful.
- **Want to write code?** See [CONTRIBUTING.md](CONTRIBUTING.md). Support for another AI app is one file.
- **Useful to you?** A star helps other people find it.

<sub>The screenshots show text and Table 4 from J. P. A. Ioannidis, "[Why Most Published Research Findings Are False](https://doi.org/10.1371/journal.pmed.0020124)", *PLoS Medicine* 2(8): e124 (2005), under the Creative Commons Attribution License.</sub>

---

## 中文说明

选中一段笔记，双击 Alt（Mac 上是 Option ⌥）。插件会逐条核实其中的事实，只改确实错的地方，并给出原文依据：哪句话、表格里的哪一格、哪张图。你的原话不变。

**不需要 API key。** 如果你有 ChatGPT 或 Claude 套餐，插件直接使用你电脑上的 Codex 或 Claude Code：

1. 安装官方应用 [Claude Code](https://code.claude.com/docs/en/setup) 或 [Codex](https://learn.chatgpt.com/docs/codex-cli)。
2. 用自己的账号登录那个应用。
3. 打开插件设置，它会自动找到，并显示可用模型和剩余额度。

**黄色 = 原文中真的有这句话。** AI 有时会编造引文，所以插件会自己再打开一次每个来源去找。找不到会明确告诉你。还可以把标黄的论文 PDF 存进仓库（实验性），显示来源中的图和表，或把数字画成图表；这些都可以关闭。

**关于账号和条款：** 插件只是启动你自己安装、自己登录的官方应用，没有 Claude 或 ChatGPT 登录入口，看不到也不保存你的密码和令牌，用的是你自己的套餐额度。Anthropic 说明[第三方应用的用量计入你的订阅额度](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)；OpenAI 也为本地和开源应用提供了 [Codex 接口](https://developers.openai.com/codex/app-server)。条款可能变化，届时仍可使用 API key。本项目与 Anthropic、OpenAI、Obsidian 均无隶属关系。

**隐私：** 选中的段落及前后文只发送给你选择的 AI 服务；引用的网页和 PDF 直接从原网站下载；不收集任何使用数据。

也可以使用 DeepSeek、Gemini、OpenRouter、Anthropic 等服务商的 API key，手机上只能用这种方式。

**开源（MIT）：** 欢迎[提出问题](https://github.com/jiwawang/obsidian-note-proofreader/issues)或[参与开发](CONTRIBUTING.md)。

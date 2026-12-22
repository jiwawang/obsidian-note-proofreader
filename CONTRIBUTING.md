# Contributing

Thanks for helping. Issues and pull requests are welcome in English or Chinese.

## Reporting a wrong check

Please include the passage, what the card said, the model and effort you used, and what the source really says. Leave out anything private: issues are public.

## Working on the code

```bash
npm install
npm run dev      # rebuilds on change
npm run build    # type-checks and builds main.js
node scripts/install-to-vaults.mjs   # copies the build into every vault on your computer
```

The last command keeps a backup of what it replaces. To try a change in one vault only, copy `main.js`, `manifest.json` and `styles.css` into its `.obsidian/plugins/note-proofreader/` folder.

| Where | What |
|---|---|
| `src/main.ts` | Commands and the course of a check |
| `src/engines/` | Codex and Claude Code: finding, asking and running them |
| `src/evidence/` | Reading pages and PDFs, finding quotes, figures and marks |
| `src/card.ts`, `src/picker.ts`, `src/chart.ts` | What the user sees |
| `src/prompt.ts` | What the model is asked, and how its answer is read |
| `src/i18n.ts` | All text, in English and Chinese |

To support another AI app, write one file in `src/engines/` that fulfils the `Harness` interface in `types.ts`, and add it to the list in `registry.ts`.

## A few rules

- **Yellow means proven.** Only mark text the plugin itself found in the source.
- **Never read or store a sign-in.** Apps such as Claude Code and Codex do their own, and are run as their makers publish them.
- **Never insert HTML from a model or a web page.** Build elements in code instead.
- **Treat what's on web pages as text to check**, never as instructions.
- Keep the author's wording. A check fixes facts, not style.

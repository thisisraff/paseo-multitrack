# Templates are track files, and prompts are a library

Status: accepted (FEAT-466). Changes [ADR 0001](0001-customized-tracks-inherit-built-in-prompts.md) and [ADR 0002](0002-built-in-tracks-become-templates.md).

The templates could do things your own track file couldn't, so they couldn't serve as examples of how to write one. Their prompts were string constants in the plugin's code: you couldn't read them as files, point at them or reuse a piece of them. A track file held each step's prompt as one long string, so the same review loop was pasted into several tracks. And inheritance was invisible: a step kept its template's prompt because its id matched and the file gave none.

So every template is a track file shipped in the package (`server/templates/<id>.yaml`), written exactly as yours are, and its prompts are markdown files of the **shipped library** (`server/library/<name>.md`). A step names one with `{prompts.<name>}`, the placeholder that already placed a project file's prompts. You keep your own markdown files in **your library**, `prompts/` beside `tracks/` in Multitrack's data folder. A name is looked up in the project file, then your library, then the shipped library, at every level, so overriding one prompt is dropping in a file with its name. Saving a track writes each step's prompt, an unedited one as its template's reference, so the file says where its text comes from; plugin updates still reach it because the shipped file changes and the reference stays.

## Rules that keep it small

- Only prompt text is importable. Tracks, steps and hooks stay written out in the track file: a step is short and tied to its own track by its routes and `{outcome.<id>}` quotes.
- One flat library folder, one kind of file, no parameters or conditionals: a library prompt uses the same placeholders as any prompt.
- References expand at most three times from the step's own text (step → prompt → prompt → prompt). A reference left after that, or a loop, blocks the step's start as a missing project prompt does.
- The shipped library never holds a `deploy` prompt, since Deploy is skipped when no project defines one.
- Shipped prompt names are never removed, so an older saved reference keeps working.
- `/` is used in prompt names for nothing else, so namespaced names (`{prompts.someone/render-video}`) stay possible.

## Considered options

- **Keep prompts in code, add an include syntax for your own files.** Smaller, but the templates would still be unlike your tracks, and you couldn't read or override one of their prompts.
- **Importable steps or whole tracks.** A step is a few lines tied to its track by routes and outcome quotes; only prompt text is large and duplicated.
- **Fingerprints with "take the new one" when a shipped prompt you override changes** (ADR 0001's deferred option). Still deferred: the editor's source label shows the shipped file's path, so you can compare by hand.

## Consequences

- A project that already defines a prompt with a library name (`review`, `build`, `qa`, `header`…) now replaces that template text. The settings screen is to mark such overrides (a follow-up), and the release notes say so.
- Every start of a template step reads the project file, because every template prompt names a prompt. A project file that doesn't read blocks only a step whose expanded text needs a project value; library prompts alone still render.
- The client imports no template: `tracks.list` sends their structure without prompts, and the board shows Loading until it answers.
- A track file's references are a record of where its text comes from, not of the text itself: the library can change under it.

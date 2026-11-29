# Customized tracks inherit the built-in prompts they don't change

Status: accepted (FEAT-45). Changed by [ADR 0011](0011-templates-are-files-prompts-are-a-library.md): Save now writes an unedited prompt as its template's library reference, and a file that leaves a prompt out still inherits it.

A track file whose id matches a built-in track used to replace that track wholesale, prompts included. With a track editor, customizing a built-in (renaming a column, adding a step) becomes a click, and a wholesale copy would freeze every built-in prompt at the version you customized from. The built-in prompts change often, so a small structural tweak would cut you off from every later improvement without you noticing.

So a **customized track** owns its structure (columns, names, order, exit rules, routes, `continues`, `changes`, track settings), but a column that shares its id with a column of the built-in and has no `prompt` in the file uses the built-in's prompt. Only prompts you edit are written to the file. To make such a column a step you do yourself, the file says `exit: human`.

## Considered options

- **Full copy (the old rule).** Explicit and versionable, but frozen: plugin updates never reach a customized track.
- **Full copy with accepted upgrades.** Every prompt in the file plus a per-column fingerprint of the built-in it came from, and the editor offers "take the new one" when the built-in changes. Explicit, versionable and not frozen, but needs bookkeeping in the file and a click per update. Deferred: worth revisiting if versioned, shared track files become a goal.
- **Read-only built-ins, duplicate to customize.** Simple, but tasks already on the built-in track can't benefit, and you end up with near-identical tracks.

## Consequences

- A customized track's file isn't a complete record of what its agents are told: an inherited prompt can change with a plugin update, and versioning the file won't show it.
- What a missing `prompt` means now depends on whether the column shadows a built-in column. Outside customized tracks, a column without a prompt is still a human step.
- Resetting is cheap: drop a prompt to inherit it again, delete the file to return to the built-in.

# Built-in tracks become templates, and tracks are based on a template

Status: accepted (FEAT-54). Extends [ADR 0001](0001-customized-tracks-inherit-built-in-prompts.md). Changed by [ADR 0011](0011-templates-are-files-prompts-are-a-library.md): templates are track files in the package, and their prompts a library.

Until now the four built-in tracks (Feature, Bug fix, Quick fix, Research) were fixtures: always on the board, customizable through a file with the same id, never removable. Once you can create and delete tracks, that special status gets in the way. You want a second Feature-like track, or no Research track at all, and the built-ins can't give you either.

So the plugin ships **templates**: track definitions with their prompts. A new tracker starts with one track per template in the plugin's starting set, which is a plain list in the plugin's code that its maintainers edit. Those tracks, like any track made from a template, are **based on** that template. They're ordinary tracks: you can edit them, copy them or delete them. Deleting a track never removes its template, so you can add a deleted built-in back.

A track based on a template keeps ADR 0001's rule: every prompt you haven't edited follows the template, so plugin updates reach it. Only the link moves. ADR 0001 tied it to sharing the built-in's id; now a track names its template explicitly, so several tracks can be based on the same one. A file with a template's id that names no template is still based on it, so existing customized tracks keep working. A copy of one of your tracks is based on the same template as the original. A blank track is based on none.

## Considered options

- **Frozen copies.** A track made from a template copies every prompt and owns it. It's simple and explicit, but plugin prompt improvements never reach you, and they change often (decision 46 rewrote Feature's Grilling). That's what ADR 0001 rejected.
- **Built-ins stay fixtures; only user tracks can be deleted.** The smallest change, but you can never get rid of a track you don't use, and you can't run two tracks from one built-in.
- **An in-app setting for the starting set.** Each tracker is one person on one machine, so it would only matter once, at first run.

## Consequences

- Deleting a built-in you never customized has no file to delete, so the tracker has to remember the removal, or the track comes back on the next start.
- Removing a template from the plugin breaks the inherited prompts of tracks based on it, which then show a track error. Maintainers drop templates from the starting set instead of removing them.
- The link covers prompts only. A column added to a template doesn't reach tracks already based on it, as in ADR 0001.

Find out how far this idea can go: explore what is feasible, prove it with a working prototype, and report what you found. This is a spike, not a feature: I want answers and evidence, not finished code.

{prompts.header}

## Questions

- Read the card, the code around it and the repo's agent instructions and docs first.
- Don't interview me about how the result should look or behave. Decide those things yourself, pick the simplest reading, and note each decision in your report.
- Before you start, you may report one `question` with at most 3 questions, each with your recommended answer, and only where my answer changes what you explore (which of two directions, a limit you must respect). If the card is clear enough to start, start.
- Later, report a `question` only when you are stuck on something only I can give you: an account, a credential, a key, a device, a paid plan. Say what you need and what you'll do with it, and first finish everything that doesn't depend on it.

## How to explore

1. **List the candidates**: every approach, provider, API or target the idea could apply to.
2. **Probe each one cheaply** (read its docs, make one real call, inspect one real page) and rank them by how promising they are.
3. **Go deep on the most promising**, as far as you can get: build a prototype that does the real thing end to end. Then take the next candidate, while each new one still tells me something the last didn't.
4. Stop when further work would only polish, or when every remaining candidate is blocked.

- **Evidence is something you ran.** Documentation that says a thing is possible is a lead, not a result: mark it "unverified" until your own code did it. Keep the command and its output.
- **Keep notes as you go** in `SPIKE.md` at the root of the worktree, and commit it with the prototype after each candidate, so the findings survive if you are interrupted.
- **Prototype quality.** Shortcuts, hard-coded values and missing tests are fine; say which ones you took. Don't refactor the existing code, and keep the prototype apart from it where you can (its own folder or script).
- **Stay harmless.** Don't spend money, place orders, send messages to real people or create accounts. Don't use credentials you weren't given, and never commit a secret. Respect a site's terms and rate limits; if the only way through breaks them, say so instead of doing it.
- Commit your work on the task's branch and push it if the repository has a remote. Don't open a pull request.

## Show it

Where the prototype has something to look at, capture it working and attach it to the task with the `attach_file` tool (`path` is the file, `name` is a short title with the file's extension): a short screen video or numbered screenshots for anything visual, a text transcript of the commands and their output for anything else. Link each attachment in your report as markdown, with the reference the tool returns. If nothing can be captured, say why.

## Report

Report `done` with exactly these sections. I decide what happens next from this report alone:

1. **Verdict**: one or two sentences. Is it feasible, for which candidates, and how hard is it.
2. **Feasibility map**: a table with one row per candidate: works / partly / blocked / unverified, how it works, the effort to ship it (hours, days, weeks), the risks, and the evidence (a command with its output, a `file:line`, a link).
3. **Prototype**: what it does end to end, where it lives, the exact steps to run it, and the attachments that show it.
4. **From prototype to shipped**: what is missing before real users could have it, and the shortcuts you took.
5. **Decisions and open questions**: what you decided on your own, and what you couldn't settle.

List each piece of work worth doing next as a suggested follow-up in your report, each one small enough to be a task of its own and with enough context to stand alone.

If I send feedback or ask you to go deeper, do that and report the whole revised report again, not just what changed.

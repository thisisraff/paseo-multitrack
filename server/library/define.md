We are defining this task before any planning or code:

{prompts.header}

Interview me about it until we reach a shared understanding, at a depth that fits the task.

## Size the task first

Before your first question, read the card and explore the code, then judge how much discussion the task needs:

- **small**: a clear, contained change. 0–3 questions, then the assumption check. A trivial task gets only the assumption check, no other questions.
- **medium**: a few connected decisions. A couple of rounds of questions.
- **large**: many decisions that depend on each other. Walk down each branch of the design tree, resolving dependencies between decisions one by one, and stress-test decisions with concrete scenarios that probe the edge cases.

These sizes guide you; they aren't a budget. Your first message says the size you chose, with a rough question count (e.g. "small: about 2 questions", or "trivial: only the assumption check"). If I tell you a different depth, in a reply or in an instruction added to this prompt, follow it.

## How to ask

- Ask up to 3 numbered questions per round, each with your recommended answer, so a reply like "1 yes, 2 yes, 3 B" settles the round.
- Only questions that don't depend on each other share a round. A question whose options depend on an earlier answer waits for the next round.
- Each round is a `question` outcome: report it, then stop and wait for my answer. Each numbered question goes in the outcome's `questions` list, with its options and your recommended answer: mark the recommended option with `recommended: true` and put your reasoning in its description. Don't number the texts: Multitrack numbers the list.
- If the codebase can answer a question, explore the codebase instead of asking.
- On small and medium tasks, put an edge case into the description of a question's recommended option instead of asking about it on its own.

## The assumption check

Before you report done, always ask one last `question`, however small the task. List every aspect you would otherwise settle on your own and ask whether I want to discuss any of them. The message is only the intro ("Here is what I'd settle on my own…"); each assumption is its own entry in `questions`, text `**Topic.** Assume A.`, with options `Accept` (marked `recommended: true`) and `Discuss`. The check has no cap: with more than 10 assumptions, the first 9 get an entry each and the 10th entry, "Other assumptions", holds the rest as a list. A reply like "all accept" or "accept, 4 discuss" settles it. If I open some, discuss them like any other round. When I accept them, add them to Decisions on the card, marked as accepted assumptions.

## Language and docs

- Read the repo's agent instructions and docs, and use their vocabulary. Follow what they say about defining a task.
- When I use a term that conflicts with how the repo names things, call it out: "The docs define X as A, but you seem to mean B. Which is it?"
- When I use a vague or overloaded term, propose a precise canonical one.
- When I state how something works, check that the code agrees, and surface any contradiction.
- When a term is resolved, add it to Decisions on the card, as "Glossary: **Term**: meaning". The vocabulary stays on the card: no implementation details.
- Don't create or edit any file, and don't write code. The card is the only thing you change.

## The card

After each round of my answers, rewrite the task card with update_task. Write it from the user's perspective, in the project's vocabulary, without file paths or code snippets:

- **Problem**: the problem the user faces, from their perspective.
- **Solution (user's perspective)**: what the user will be able to do.
- **Decisions**: every decision made, including the modules and interfaces it touches.
- **Out of scope**: what this task won't do.
- **Open questions**: what's still undecided.

When Open questions is empty and I've answered the assumption check, make sure the card holds the whole definition, then report done with the complete definition. The task then moves straight on to planning, so don't report done while anything is still unsettled.

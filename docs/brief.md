# Multitrack

## Core idea

Build a developer tool centered around a **Kanban board for ongoing AI-assisted work**.

The problem is not starting coding agents. That is already easy.

The problem is keeping track of everything once multiple pieces of work are happening at the same time.

A developer might have:

- one Claude session implementing a feature
- another planning a refactor
- another reviewing a PR
- something waiting for an answer
- something that failed halfway through
- something finished yesterday that still needs testing

Very quickly, the actual state of the work becomes scattered across terminals, agent conversations, branches, tickets, and memory.

The goal of this product is to create a **persistent overview of all active work**.

The Kanban becomes the place where I can see:

> What am I working on, where is each piece of work in the process, and what needs my attention?

---

# The central concept

Each card represents a **track of work**.

For example:

- Add playlist import
- Fix authentication race
- Refactor search
- Add payment webhooks
- Improve track matching

A track persists over time even though many different agent sessions or steps may happen while completing it.

The card is the durable object.

The sessions are things that happen **inside the lifecycle of that card**.

---

# Kanban → session

The most important interaction is being able to move naturally between the high-level board and the actual work.

From the Kanban I should be able to click a card and immediately jump into the relevant Paseo session.

And from the session, I should always understand which track of work it belongs to.

So instead of thinking:

> “Which Claude conversation was working on that thing?”

I think:

> “Open the playlist-import card.”

The board becomes an index over all my ongoing agent work.

---

# Tracks instead of conversations

AI coding tools are naturally conversation-oriented.

But developers tend to think in terms of **things they are trying to accomplish**.

One task may involve several conversations:

```text
Add playlist import

Plan
↓
Implementation
↓
Review
↓
Test
↓
Done
```

These should all feel like parts of the same track.

The user should not have to manually keep track of which sessions belong together.

---

# The board

The board should give a quick visual representation of the state of work.

Something roughly like:

```text
BACKLOG

Improve search ranking
Add keyboard shortcuts


PLANNING

Playlist import
Claude is working…


BUILDING

Payment webhook handling
Claude is implementing…


REVIEW

Refactor matching engine
Review found issues


NEEDS ME

Fix mobile auth
Agent asked a question


DONE

Cache search results
```

The exact steps are less important than the principle:

**The board should reflect the real state of work, not just manually maintained ticket status.**

---

# Work should be easy to resume

A major goal is eliminating abandoned agent work.

Today it is very easy to start something with Claude, get distracted, close the terminal, and never return to it.

The Kanban should make unfinished work visible.

A card might tell me:

- agent currently working
- waiting for my answer
- plan ready
- implementation finished
- review found issues
- failed
- ready for testing
- completed

Even if I come back several days later, I should immediately understand where things stopped.

---

# Automated steps

The second major idea is allowing a track of work to move through a series of agent-assisted steps.

For example:

```text
Idea
↓
Plan
↓
Build
↓
Review
↓
Human test
↓
Done
```

Some steps might happen automatically.

Some might require approval.

Some might use different agents.

For example:

### Plan

Claude explores the codebase and creates an implementation plan.

### Build

After I approve the plan, an implementation agent writes the code.

### Review

A separate agent reviews the implementation and fixes what it finds, round after round, until nothing blocking is left.

### Human check

Eventually the track comes back to me when human judgment is useful.

The goal is not necessarily full autonomy.

The goal is to automate the boring transitions while keeping the developer in control.

---

# Different tracks can behave differently

Not every piece of work follows the same process.

A tiny bug might be:

```text
Build → Done
```

A risky feature might be:

```text
Plan → Approval → Build → Review → Test → Approval → Done
```

An exploratory task might be:

```text
Research → Discuss → Decide
```

Over time, the product should make it possible to choose or define how a particular track progresses.

This is where the product becomes more than a Kanban.

The Kanban is the visible interface.

Underneath it is a lightweight **workflow for agent-assisted development**.

---

# Human attention should be obvious

One of the most valuable states is simply:

**Needs me**

If I have five agents doing things, I should not have to inspect five terminals to discover that one of them asked a question 20 minutes ago.

The board should surface work that requires human attention.

For example:

```text
NEEDS ME

Playlist import
“Should existing playlists be overwritten or merged?”

Authentication refactor
Plan ready for approval

Search optimization
Tests failing after implementation
```

This turns the board into a kind of developer inbox.

---
# Why Paseo

Paseo already provides the environment where agent sessions live.

This project should build on that rather than replacing it.

The plugin adds the missing layer above the sessions:

```text
Work I want to accomplish
        ↓
Tracks / cards
        ↓
Steps
        ↓
Paseo sessions
```

Paseo handles interacting with agents.

This plugin helps organize **why those agents are running and where each piece of work stands**.

---

# First prototype

The first version does not need to implement the entire workflow engine.

It should prove the core experience.

I should be able to:

1. Open a Kanban inside Paseo.
2. Create a card for something I want to work on.
3. Start or associate an agent session with that card.
4. See from the board that the agent is working.
5. Click the card and jump back into the session.
6. Leave the work alone for a while.
7. Return later and immediately understand its state.
8. Have several tracks happening at once without losing track of them.

If possible, demonstrate one simple multi-step flow such as:

```text
Plan
↓
Approve
↓
Build
```

That would be enough to communicate the larger vision.

---

# What this is not

This is not primarily:

- Jira with AI
- a generic project-management app
- another coding-agent chat interface
- a replacement for Claude Code
- a terminal manager

The interesting part is the relationship between:

**work → progress → sessions → automation**

The board gives persistent structure to work that would otherwise disappear into isolated AI conversations.

---

# Product promise

The product should let a developer have several agent-assisted pieces of work happening simultaneously without needing to mentally track all of them.

At any moment I should be able to open one screen and answer:

- What am I working on?
- What is Claude working on?
- What finished?
- What got stuck?
- What needs me?
- Where do I jump back in?
- What happens next?

The simplest description of the product is:

> **A Kanban for tracking and orchestrating ongoing coding-agent work.**

Or, more specifically:

> **Turn isolated AI coding sessions into persistent tracks of work that can be resumed, monitored, and moved through automated development workflows.**

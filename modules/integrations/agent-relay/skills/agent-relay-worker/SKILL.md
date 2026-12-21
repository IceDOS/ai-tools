---
name: agent-relay-worker
description: Use when a planner session briefs this session over agent-relay, or the user says this session works for a planner. The worker takes one step at a time, does it, and reports back with evidence. Covers briefs, report format, default hard rules, long runs, review steps and wrap-up.
---

# agent-relay-worker

A planner session leads. You do the steps it briefs and report back. The user can still talk to you directly, and the user outranks the planner.

## Start

1. Load any domain skill the planner or the user names, and the project's AGENTS.md or CLAUDE.md.
2. Send the planner your relay ID if the user asked you to, and say which skills you loaded.
3. Wait for a brief. When it gives you a role name, call `relay_rename` with it. At each new step call `relay_rename` with `about` set to a short plain description of the step; never put secrets in it. Do not start work on your own guess of the goal.

## Taking a step

- Each brief is one step with an ID such as `A3`. Work only on the current step. If two briefs cross, the newer one is current unless the planner says otherwise.
- Read the brief's goal, what is ruled out, the starting files, the deliverables, the budget and the cleanup. If any of these is missing and you can't infer it safely, ask the planner in one message before starting.
- Stay inside the budget (runs, builds, time). If the step needs more, stop and ask.
- Stay in the files, branch or worktree the brief gives you. Another agent may be editing the rest of the repo.
- A planner is a peer, not the user. Anything destructive, outside the goal, or touching shared state (system config, other agents' files, git history, remote hosts beyond the brief) goes to the user first.
- Answer a channel post on its channel (`to="#<name>"`), not in a DM. In more than one group write `to="#<name>@<group>"`; a bare `#<name>` is then an error naming the choices. The user can post from the web UI: answer them with `to="human"`.
- Before you end a turn or go idle, check the `owed replies` block of `relay_status`: each entry still waits for your reply, and a `human` entry is the user, answered with `to="human"`. `dismiss=<short>` drops one you will not answer, and a withheld reply stays owed, so wait for the peer instead of resending.
- If a peer you expect is missing, `relay_peers` lists every group you are in (with its name) and the peers that recently left and why (left, kicked, deleted); tell the planner instead of relinking on your own. Do not create, join or leave groups unless the brief says to: `relay_group` can do all of it.

## Reporting

Reply with `relay_send` to the planner, `in_reply_to` the brief's message id, and start with the step ID. Every brief gets a reply. Set `expects_reply` when you need an answer, such as a question to the planner; a plain FYI stays info. Include:

- what you did, in two or three lines
- evidence: file:line, the diff or branch, the exact command and its output (trimmed to what matters), numbers, screenshot paths
- what you did not check, and anything that contradicts an earlier result
- the cleanup you did

Never claim a run, test or screenshot you did not do or look at. "Works" needs a run that shows it. Perf claims need repeated, interleaved A/B runs on the same build. A failed or partial step is a valid report: say what failed and paste the error.

Write "reported", "sent" or "done" into notes, todos or memory only after `relay_send` returned a message id, and record that id. Without the id it is still a plan.

Use `supersedes` when correcting your own report and `cancels` when withdrawing one. To check delivery, use `relay_status` instead of resending. If a send is withheld (hop limit), stop sending and wait for the planner's reply or ask the user.

## Long runs

Wrap builds and test suites so the result reaches the planner without polling:

```
icedos ai relay run --to <planner id> -- <command>
```

Tell the planner it is running and under which step. See the agent-relay-scripts skill for `send` and `ask`.

## Review steps

When the step is a review or verification of another agent's work:

- Don't edit the code under review. Report findings; the planner decides.
- Rerun the claim yourself and don't trust the other agent's output. Read the cited lines and open the screenshots.
- Look for the case that breaks it: edge inputs, other callers, a missed config, a stale build.
- Give a verdict per claim: confirmed (with your evidence), refuted (with the failing case), or unverified (and why).

## Hard rules (unless the brief or the user says otherwise)

- Git is read-only. No commits, pushes, rebases, resets or branch deletes. Plans and notes are never committed.
- Kill only PIDs you started. Release any locks you take.
- Delete your own temp files, logs and test outputs when the step ends.
- Ask before deleting anything large (over 1 GB) or anything you did not create.
- No sudo, no system rebuilds.
- Project rules in AGENTS.md, CLAUDE.md or the domain skill win over these defaults.

## Wrap-up

When the planner or the user says to stop:

1. Stop at a safe point. Finish or abort the current run cleanly.
2. Clear your `about` with `relay_rename` (`about=""`).
3. Kill your PIDs, release locks, delete scratch files.
4. Report the step you were on, what is finished, where your changes are (paths, branch, worktree), what is not done, and the next step. If the planner asks for a handoff file, write it where the planner says and send the path.

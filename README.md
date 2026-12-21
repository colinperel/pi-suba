# pi-suba

`pi-suba` is my spin on subagents in [Pi](https://pi.dev): delegated Pi sessions with optional
visible terminals.

Inside tmux or Rex, children open in native splits you can watch and interact with. Elsewhere,
children run in the background using Pi's long-lived RPC mode. Guidance, results, and lifecycle
are independent of the terminal. Launches return without waiting for the
child result; results and help requests arrive asynchronously in the parent session.

## Why pi-suba?

- **Visible when supported:** native interactive splits in tmux and Rex, with background fallback elsewhere.
- **Non-blocking:** the parent can keep working after each child target is created.
- **Interactive:** the parent or user can send guidance to a live child.
- **Asynchronous:** completion, failure, and help requests start a new parent turn automatically.
- **Flexible:** choose models, thinking levels, tool access, context, prompts, and extensions.
- **Resumable:** continue a completed or interrupted child's existing session.

## Requirements

- [Pi](https://pi.dev) 1.6.0 or later
- macOS or Linux (`/bin/sh` and `ps`)
- Optional: `tmux` or `rex` on `PATH` for native visible splits

## Install

```sh
pi install npm:pi-suba
```

Start Pi anywhere. For visible tmux children:

```sh
tmux new -s pi
pi
```

## Quick start

Ask the parent to delegate an objective:

```text
/suba investigate the flaky login tests and fix the root cause
```

The parent identifies focused workstreams, launches one or more children, and continues without
waiting. Children appear in native splits where supported, or run in the background. When a child finishes or asks for guidance, its message appears
in the parent conversation and starts a new turn.

Running `/suba` without arguments opens a multiline task editor. If the parent is busy, the request
is queued as a follow-up.

## How configuration fits together

`pi-suba` works without any configuration files. Add them only when you want to customize how the
parent delegates or how children launch:

| Resource | Controls |
| --- | --- |
| `config.json` | Global launch defaults, extensions, and activity display |
| `instructions.md` | When and how the parent should delegate |
| `profiles/*.md` | Reusable child models, tools, context loading, and system prompts |
| `suba` arguments | Overrides for one child launch |
| `artifacts/` | Generated child sessions and runtime state |

The parent uses `instructions.md` to decide whether delegation fits the task. A launch selects a
profile, then applies any explicit tool arguments. Where the same model, thinking, or completion
setting appears in multiple places, the launch value wins over the profile, and the profile wins
over `config.json`.

A typical setup starts with `instructions.md`. Add `config.json` when you want shared defaults, and
add profiles when distinct kinds of children need different capabilities.

## How it works

1. The parent calls `suba` with a name and a focused task.
2. `pi-suba` creates a child session and selects tmux, Rex, or background execution.
3. Parent guidance and child activity/lifecycle events use files under `~/.pi/agent/suba/artifacts/`.
4. A parent-side watcher updates the activity widget and delivers results.
5. The child completes automatically when settled, unless automatic completion is disabled.

The parent tool call returns after launch. Results are pushed to the parent, so the
parent should never sleep or repeatedly poll for completion.

## Delegation and context

Children use fresh context by default and receive no parent conversation. Prefer fresh context
for self-contained tasks and parallel children with separate scopes, especially when they can
modify files. Supply the required context in the task or point to accessible authoritative sources
instead of copying them into a handoff.

For an existing task, name its repository, workspace, reference, and commands to read it. For
example, an Aven assignment can give the task reference and workspace with `aven context REF` and
`aven show REF --full` as read commands. A reference without enough information to find and read
it is not self-contained.

Put task-relevant coordination in the launch prompt. Include coordination only when it affects
the child's scope, dependencies, shared resources, or authority. Omit unrelated parent activity.
Create a handoff only for reusable context not already available from those sources, such as a
shared design decision or cross-task constraint. Create it before launching dependent children,
and name the file and its purpose in their tasks.

Use `context: "fork"` only when essential conversation history cannot be supplied in the task or
referenced material. Forking copies the parent branch up to, but not including, the latest user
message. Inherited history is background; the latest assignment defines the child's scope.

### Resume or start fresh

When a follow-up arrives, resume the child when its accumulated knowledge is costly to
reconstruct, such as an active implementation failure, a subtle continuation of an
investigation, or retesting resources it created and owns. Prefer a fresh child, or parent
execution when that matches the coordinator role, for a self-contained mechanical correction
with a complete diagnosis or a different workstream.

A completed task or phase boundary alone is not a reason to discard useful context. Reuse can
preserve design rationale, rejected approaches, API discoveries, and resource ownership. Treat
[last-request context tokens](#last-request-context-tokens) as a decision aid, not an exact cost
estimate or automatic cutoff. Apply the same judgment when token metadata is unavailable.

## Parent tools

| Tool          | Purpose                                               |
| ------------- | ----------------------------------------------------- |
| `suba`        | Launch a child and return after target creation       |
| `suba_send`   | Send guidance to a live child by ID                   |
| `suba_finish` | Record a verified result and stop an idle or awaiting-parent child |
| `suba_resume` | Continue a completed or exited child's session        |
| `suba_list`   | Take a one-time snapshot of child status and activity, or read one child's full record by `id` |

The `suba` tool accepts:

| Parameter      | Description                                                  |
| -------------- | ------------------------------------------------------------ |
| `name`         | Short label for the child                                    |
| `task`         | Focused, self-contained assignment                           |
| `profile`      | Child profile name, exposed when multiple profiles exist     |
| `context`      | `fresh` or `fork`                                            |
| `model`        | Fully qualified `provider/model` identifier                  |
| `thinking`     | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max` |
| `cwd`          | Working directory, resolved relative to the parent directory |
| `autoComplete` | Per-launch automatic completion override                     |
| `allowDone`    | Whether the child can finish explicitly with `suba_done`      |

Explicit models must exist in Pi's model registry and belong to the active model scope.

## Worktree launches

Give each child modifying code in parallel with the parent or other children its
own linked git worktree. Read-only tasks need none. Pi-suba does not create
worktrees: make one with git, then pass it as `cwd`:

```sh
git worktree add -b fix-parser .worktrees/fix-parser
```

For parent-verified completion, disable both automatic completion and `suba_done`:

```json
{
  "name": "fix parser",
  "task": "Fix the parser, validate, and commit the result. Request merge approval with suba_ask, then wait. After merging, report success or a blocker with suba_ask and wait for the parent to finish the session.",
  "cwd": ".worktrees/fix-parser",
  "autoComplete": false,
  "allowDone": false
}
```

The child owns implementation, validation, and commits within its assigned
scope, without seeking approval for each step. Integration remains a parent
boundary: the parent authorizes merges one at a time. Ensure the child profile
has `load-skills: true` and the `merge` skill is installed in its Pi environment.
When ready to integrate, send the skill command with completion instructions
appended after a space, not a newline, so they accompany the expanded skill:

```json
{
  "id": "<child-id>",
  "message": "/skill:merge After merging, use suba_ask to report success or a blocker, then wait. Do not call suba_done; the parent will verify integration and finish the session."
}
```

Use `suba_send` for this message. The merge skill commits, rebases onto the local
base branch, resolves conflicts while preserving both branches' changes, and
merges. Children report success or blockers with `suba_ask` and remain available.
After independently verifying integration, the parent calls `suba_finish`:

```json
{
  "id": "<child-id>",
  "result": "Verified parser changes are integrated into the base branch and tests pass."
}
```

`suba_finish` accepts a child awaiting parent guidance or a running child whose
activity file confirms it has settled into waiting. An idle child does not need
to call `suba_ask` just to become finishable. It requests orderly shutdown through
that child's inbox and records the parent's verified result as completed. A visible
terminal normally closes when its child exits. It does not
merge or remove worktrees. Leave blocked children open and send guidance instead.
Finish a verified merge before authorizing the next one. A child whose working
directory was removed is reported as non-resumable; saved transcripts and results
remain available.

The worktree persists when the child finishes, and resume launches reuse it.
Remove it with git once its work is integrated or discarded:

```sh
git worktree remove .worktrees/fix-parser && git branch -d fix-parser
```

If a Rex launch response is ambiguous, pi-suba preserves artifacts rather than
deleting files a child may be using; inspect the session before retrying.

## Child tools

By default, each child receives three control tools in addition to its profile's tools:

| Tool          | Purpose                                                               |
| ------------- | --------------------------------------------------------------------- |
| `suba_done`   | Submit a final summary and optional artifact paths                     |
| `suba_notify` | Send an update and continue working without acknowledgement            |
| `suba_ask`    | Pause for parent action, including integration or a decision            |

Explicit completion needs no preceding assistant prose:

```js
suba_done({
  summary: "Implemented the adapter. Focused tests passed.",
  artifacts: ["history/2026-09-10-adapter-evidence.md"],
})
```

`summary` must contain non-whitespace text and is retained verbatim. `artifacts`
is optional and contains nonempty path strings, relative to the child's working
directory or absolute. Paths are retained as supplied and delivered as references,
not instructions. Files are not checked, read, or executed. Completion reports are
persisted in completion events and the parent session, including artifact paths;
completion does not imply parent verification or acceptance.

A report is delivered when the child settles, after queued guidance has been
processed. A user message delivered after `suba_done` invalidates that pending
report; the child should address the guidance and submit an updated report.
This also applies with automatic completion disabled. With automatic completion
enabled, a subsequent ordinary final answer can complete the child instead.
Put known follow-up questions in the resume task rather than immediately sending
a second message. If a child ends during `suba_send`, the tool reports that
processing is unconfirmed. Check its result before using `suba_resume` for any
remaining guidance.

Compatibility: new and resumed children reject empty-argument `suba_done({})`
calls. Supply a summary instead; no earlier progress text is substituted. Historical
stored completion events without a report remain readable and retain the legacy
assistant-text extraction behavior. Existing parent records remain restorable.
Automatic completion of ordinary final answers is unchanged. Parents must run the
updated extension to consume explicit reports from updated children.

When a child calls `suba_ask`, it enters an awaiting-parent state. The parent receives the question
and can answer with `suba_send`. With a visible child, you can also focus its terminal and type directly into it.

Notifications are recorded and displayed in the parent transcript without starting or
steering a parent run. They remain available in context for the next model request.
Use `suba_notify` for nonurgent updates and continue working. Use `suba_ask` for blockers,
decisions, or urgent issues that need parent action now; it wakes the parent and pauses
the child until guidance arrives. Results also wake the parent.

Historical `ping` event files remain supported as blocking questions, including on parent
restoration. Existing transcript calls to `suba_ping` remain historical records, but the old
tool is no longer registered or callable. Resumed children receive instructions to use
`suba_ask` instead; update custom prompts and tool allowlists that name `suba_ping`.
Already-running children can still emit legacy `ping` events to an updated parent.

## Configuration

Subagent resources live under `<agent-dir>/suba/`, where `<agent-dir>` is Pi's
`PI_CODING_AGENT_DIR` (default `~/.pi/agent`). For example,
`PI_CODING_AGENT_DIR=~/.pi-work/agent` uses `~/.pi-work/agent/suba/`.
Each agent directory has independent configuration, instructions, profiles, and artifacts.
Child processes receive the parent's resolved agent directory explicitly.

Default layout:

```text
~/.pi/agent/suba/
├── config.json
├── instructions.md
├── profiles/
└── artifacts/
```

All files are optional. Configuration and profiles have built-in defaults. Without
`instructions.md`, the extension adds no standing delegation policy to the parent prompt.

### `config.json`

```json
{
  "defaultProfile": "default",
  "model": "openai-codex/gpt-5.6-sol",
  "thinking": "medium",
  "autoComplete": true,
  "childExtensions": ["npm:some-pi-package"],
  "manualCompletionExtensions": ["npm:some-process-package"],
  "providerExtensions": { "antigravity": ["./extensions/antigravity.ts"] },
  "childTools": ["some_tool"],
  "manualCompletionTools": ["process"],
  "childFlags": { "some-extension-flag": "value" },
  "activity": {
    "pollMs": 500,
    "maxRows": 8
  }
}
```

| Setting                 | Built-in default      | Purpose                                     |
| ----------------------- | --------------------- | ------------------------------------------- |
| `defaultProfile`        | `"default"`           | Profile used when a launch omits one        |
| `model`                 | Pi default            | Default child model                         |
| `thinking`              | Pi default            | Default child thinking level                |
| `autoComplete`          | `true`                | Finish a child when its agent settles       |
| `allowDone`             | `true`                | Expose `suba_done`, independently of automatic completion |
| `childExtensions`            | `[]`                  | Additional extensions loaded in every child |
| `manualCompletionExtensions` | `[]`                  | Extra extensions when automatic completion is off |
| `providerExtensions`         | `{}`                  | Extra extensions loaded before `childExtensions`, keyed by child model provider |
| `childTools`            | `[]`                  | Additional tools enabled in every child     |
| `manualCompletionTools` | `[]`                  | Extra tools when automatic completion is off |
| `childFlags`            | `{}`                  | Extension flags passed to every child       |
| `activity.pollMs`       | `500`                 | Parent watcher interval in milliseconds     |
| `activity.maxRows`      | `8`                   | Maximum rows in the activity widget         |

Model, thinking, and completion settings resolve in this order:

1. Launch override
2. Profile
3. Global configuration
4. Pi default, where applicable

On launch and resume, a child with an assigned model starts on that model and cycles only through
it with Ctrl+P. This avoids resolving the parent's model list against providers the child hasn't
loaded. To use a different cycling list, set `childFlags.models` (or a profile's `flags.models`)
to a comma-separated string of Pi model patterns available in the child. Set it to `false` to
omit `--models` and inherit Pi's cycling settings. With no assigned model or explicit cycling
list, Pi chooses both as usual. This does not change the parent's cycling list.

Children start with automatic extension discovery disabled. `childExtensions` lists the packages or
files loaded explicitly in every child. It accepts npm package sources, absolute paths, `~/` paths,
and relative paths. Relative paths resolve from the active Pi agent directory, matching relative
package sources in Pi settings. `providerExtensions` accepts the same sources: launch and resume
prepend only the list matching the resolved `provider/model` before `childExtensions`, without
loading a source twice. If no child model is specified, Pi chooses the model and `providerExtensions` are skipped.
`manualCompletionExtensions` accepts the same sources and loads them after `childExtensions` only
when the resolved `autoComplete` is false, including when a launch overrides the profile (and on
resume).

Children also start with an explicit tool allowlist: the profile's tool policy plus the Suba tools.
Pi hides any other tool, including tools registered by `childExtensions`. List those tool names in
`childTools` to enable them in every child. For tools that need the child to stay alive, such as
`process`, list them in `manualCompletionTools` instead. These are added only when the resolved
`autoComplete` is false, including when a launch overrides the profile.

Apart from the built-in `models` option above, `childFlags` passes CLI flags registered by child
extensions (`pi.registerFlag`). A string value
becomes `--name=value`; `true` passes a boolean flag and `false` omits it. A profile's `flags` map
overrides individual entries, so a profile can change or omit a flag set for every child. String
values pass through unchanged. A child fails to start with "Unknown option" when no loaded child
extension registers a flag. `suba_resume` reuses the flags saved at launch, so a configuration or
profile change, including a fixed flag name, applies only to children launched afterward. Names
and values a process argument cannot carry exactly (a NUL character or an unpaired surrogate) are
rejected, as are names that contain `=`. Profile front matter is read with Pi's own parser, as for
skills, so YAML converts keys such as `01` to strings before validation.

Configuration and profiles are read when the parent session starts.

### `instructions.md`

`~/.pi/agent/suba/instructions.md` is appended to the parent system prompt. It is user policy, not
required configuration. Keep it to delegation decisions and model routing; the sections on
[context](#delegation-and-context) and [worktree integration](#worktree-launches) provide examples
and operational details.

This is a reasonable starting point:

```markdown
# Subagent delegation

Use suba only when the user explicitly requests subagents (including `/suba`).
A skill invocation alone does not authorize suba; follow its specified agent or
consultation mechanism. Keep single-target reviews and investigations with the
parent unless delegated review is requested.

Delegate a bounded outcome with scope, ownership, authority, acceptance
criteria, and relevant paths. Include known follow-ups and only coordination
that affects the assignment. Let children resolve ordinary implementation
choices.

Prefer fresh, self-contained context. Fork only when essential history cannot
be supplied otherwise. Resume when retained knowledge is worth the context
cost; handle fully diagnosed small corrections directly when your role permits.
Continue with fresh context when a concise handoff of the current commit,
decisions, remaining work, and relevant paths is cheaper than retaining the
session.

Keep tool output bounded: summarize successful checks and retain verbose logs
outside context; include relevant failure excerpts. Validate affected behavior
during iteration and run required full checks at integration gates. Include
these constraints in child assignments that involve testing.

Request review of a stable revision after known blockers are fixed. Batch
corrections before re-review and focus follow-ups on the changed code and tests.
Batch actionable guidance; reference reports and finding IDs rather than
rewriting them, preserving accepted priorities and qualifications. Keep short
findings inline; use dated history/ reports when another agent needs substantial
detail. Distinguish inspected evidence, executed results, and recommendations.

Require approval for changes to ownership, agreed contracts, or authorization.
Authorize worktree merges individually, verify integration, then `suba_finish`.
Follow tool instructions for the merge protocol.

# Subagent model selection

Use configured model and thinking defaults unless another available model
better fits the task.
```

Replace the model-selection paragraph with concrete model and thinking guidance when you want the
parent to route different kinds of work differently.

## Profiles

Profiles are Markdown files under `~/.pi/agent/suba/profiles/`. Frontmatter controls how the child
launches, and the Markdown body becomes part of its system prompt.

```markdown
---
name: explore
description: Read-only investigation
model: anthropic/claude-haiku-4-5
thinking: low
tools: read-only
load-context: false
load-skills: false
system-prompt: append
auto-complete: true
---

Investigate the delegated task without modifying files. Report concrete findings with relevant file
paths.
```

Supported fields:

| Field           | Default        | Description                          |
| --------------- | -------------- | ------------------------------------ |
| `name`          | File name      | Profile identifier                   |
| `description`   | None           | Summary shown to the parent          |
| `model`         | Global setting | Fully qualified child model          |
| `thinking`      | Global setting | Child thinking level                 |
| `tools`         | `default`      | Tool policy                          |
| `load-context`  | `true`         | Load Pi context files                |
| `load-skills`   | `true`         | Load Pi skills                       |
| `system-prompt` | `append`       | Append or replace Pi's system prompt |
| `auto-complete` | Global setting | Profile completion behavior          |
| `allow-done`    | Global setting | Allow explicit completion with `suba_done` |
| `flags`         | `childFlags`   | Extension flag overrides             |

Two tool policies are available:

| Policy      | Child tools                     |
| ----------- | ------------------------------- |
| `default`   | `read`, `bash`, `edit`, `write` |
| `read-only` | `read`, `bash`                  |

Both policies include `suba_notify` and `suba_ask`, plus `suba_done` when allowed. `read-only` limits Pi's direct tool
selection, but `bash` can still modify the filesystem. It is not a security boundary.

A built-in `default` profile is available whenever no custom profiles exist or `defaultProfile` is
`"default"`. It uses the default tool policy, loads context files and skills, and adds no profile
prompt. Create `profiles/default.md` to customize or explicitly keep it alongside a custom
`defaultProfile`.

## Terminal hosts

Host-specific behavior is selected in `src/shared/terminal.ts`; the tmux layout helper
retains its existing stacking and equal-height behavior. Selection prefers `TMUX_PANE`
(also when tmux runs inside Rex), then `REX_BLOCK`, otherwise background execution.

- **tmux:** the first child opens beside the current parent; additional children stack
  below it with equal heights. Only panes owned by that parent are grouped.
- **Rex:** the first child opens to the right of the parent block, leaving the parent
  with 65% of its original width without taking focus; additional children owned by that
  parent stack vertically in that right column at equal heights. Commands use Rex's
  default login-shell environment so GUI-started servers can find the user's tools.
- **Background:** Pi runs in RPC mode, with diagnostics/events in `process.log`. Use the
  parent tools for guidance and results; no separate child TUI is created. Background
  children stop when the parent session shuts down or reloads, or the parent process
  exits; resume their saved sessions afterward. A parent-teardown exit, or a zero exit
  whose session does not end in a provider error, is interrupted without a completion
  event, never successful completion. Rejected RPC
  prompts and failed guidance commands report failure; recoverable extension hook errors
  do not. Raw diagnostics stay in the private log. Headless extension dialogs
  are cancelled rather than left waiting for an unavailable interactive user.

Messages never simulate typing. Each launch has a separate inbox and receipts, so
resuming cannot replay an earlier launch's commands. Skill commands sent by `suba_send`
expand through Pi's normal command API. While an idle child is compacting or still
starting a prompt (its task, typed input, or earlier guidance), later guidance waits
unacknowledged for it to reach the model; a start that shows no progress for 30 seconds
is treated as lost. Process identity and exit files, not pane
existence, determine liveness for new children. A selected native backend failure is
reported, not retried in another backend, because it may already have created a child.

There is no placement argument or setting. Launch and resume schemas reject obsolete
placement arguments; remove them from saved launch recipes.

Legacy `placement` and `sharedWindowName` config keys are accepted but ignored and can
be removed. Stored child `placement` and `windowId` fields are discarded on restoration.
Existing pre-inbox children stay in their panes and remain watchable and finishable.
An updated parent cannot send inbox guidance to an older child: interact with it directly,
then resume it after it exits to adopt the new protocol.
Resuming uses the current parent pane, never a historical child window. Historical tool
results remain readable without displaying obsolete placement metadata.

## Activity, completion, and resume

While children are live, the parent TUI shows an activity widget above the editor. It includes each
child's state, current model or tool activity, thinking level, and elapsed time.

Completed reports appear as compact previews. Expand the message with Pi's normal tool-output
control to read the full report and metadata.

With automatic completion enabled, a child completes when its agent settles successfully. Set
`autoComplete` or profile `auto-complete` to `false` to keep it interactive between turns until it
calls `suba_done`, the parent calls `suba_finish`, or the child exits. Set `allowDone: false`
(profile: `allow-done: false`) to remove `suba_done`; `suba_resume` retains this setting unless
overridden. When a manual child settles with a nonblank final text answer instead of an
explicit handoff, Suba forwards the answer as a guidance request and leaves the child open.
This does not count as completion or merge approval. A terminal provider error or failed overflow recovery ends the child
and reports the failure to the parent in either mode. User-aborted turns leave the child waiting.

If a child closes without a result, it can be marked interrupted. Use `suba_resume` with its stable
child ID to continue the same session with a new task.

If a live child's Pi session has reported no activity 60 seconds after launch, the parent gets one
message asking it to inspect the child's terminal and launch script: the launch is usually waiting on
an interactive prompt nobody is watching. The child stays running.

`suba_send` delivers only to live children. If a known child has already reached a terminal state,
its failed response says the message was not delivered, includes the bounded latest result or failure
when available, and gives the stable ID for `suba_resume`. An unknown ID is reported separately and
is not presented as resumable. A failed send never resumes a child automatically.

### Completion runtime

The parent sees `Submitted by: provider/model` above successful reports, including the response
model when different and the assistant's thinking level when recorded. The report text and artifact
references are unchanged. `unavailable` means there is no unambiguous submitting assistant; do not
infer one from the selected model, launch settings, or usage.

Terminal `suba-result` messages carry `details.runtime`. The same snapshot appears in `suba_list`
and `suba_finish` details. It describes the latest launch or resume, not inherited history:

- `requested.model` and `requested.thinking` are the resolved launch options, if specified.
- `submittedBy` identifies the assistant that called `suba_done` (by accepted tool call ID; older
  events require a unique matching report) or supplied the returned text for automatic completion.
  Failed, interrupted and parent-authored `suba_finish` results have no submitter. `lastAssistant`
  describes the last attempt, which need not be the submitter. Both use Pi's assistant `provider`
  and `model`, plus `responseModel`, `thinking` and `providerThinkingLevel` when available.
- `startedAt` and `finishedAt` are Unix milliseconds; `elapsedMs` ends at the child event or, if
  unavailable, when the parent observes the outcome.
- `turns` counts assistant messages, including failed attempts. `routeSwitches` counts changes in
  provider or response model (falling back to assistant model) between consecutive known attempts.
  `compactions` counts recorded compactions. `usage` totals available Pi token and cost records,
  including tool and summary usage. This snapshot does not add a second charge to Pi session totals.

Session-derived fields are best effort. Older stored records may lack `runtime`. No additional
telemetry is collected; the snapshot excludes prompts, tool arguments and conversation text.

### Last-request context tokens

Completion notifications and `suba_list` include the latest measured child
request context, including cached input. The JSON field
`lastRequestContextTokens` is the exact reported count; the accompanying label
is `Last request context`. It is not cumulative usage or a prediction of the
next request. Guidance, tool changes, or compaction can change the next size.

The measurement uses Pi's normalized assistant usage: `input + cacheRead + cacheWrite`. Output tokens and the `cacheWrite1h` subset are not added. Missing,
incomplete, or all-zero provider usage is unavailable, not a measured zero.
If a later request has no usable measurement, the latest known one is retained.
The value persists with child status and is reconstructed from the child
session's active branch on resume. This is informational only, with no cost
estimate, cutoff, or required status lookup.

### Inter-extension activity

The parent extension emits `suba:activity` on `pi.events` with an unversioned
`{ activeCount: number }` snapshot for the current parent session. The count includes children
starting or working, including newly launched children before their first activity file. Waiting
children and terminal records are excluded, independently of the TUI widget.

Snapshots are emitted when the count changes, after restored children have been checked, and as
`{ activeCount: 0 }` on session teardown. Other extensions can subscribe and then emit
`suba:activity:request` to request the current snapshot. Requests before restoration finishes are
satisfied by the restoration snapshot, not a provisional zero. The request listener is removed on
teardown. Child changes are observed at the configured `activity.pollMs` interval, also without a UI.

## Artifacts and environment variables

Each child stores its session, prompt files, activity, lifecycle events, launch script, and process
status under:

```text
~/.pi/agent/suba/artifacts/<parent-session-id>/<child-id>/
```

The parent registry is persisted in the parent Pi session, so reopening that session restores known
child records and resumes watching live children.

| Variable             | Purpose                                                |
| -------------------- | ------------------------------------------------------ |
| `SUBA_ARTIFACT_ROOT` | Override the artifact directory                        |
| `SUBA_PI_EXECUTABLE` | Select the executable used to launch child Pi sessions |

## Development

```sh
npm install
npm test
npm run check
```

`npm run check` runs type checking, tests, and linting. Use `npm run format` to format source files.

Cua sandbox helpers provide deterministic desktop testing with fake child Pi processes and optional
real-model smoke coverage. See [`CUA_SANDBOX.md`](CUA_SANDBOX.md).

## Release

Releases require an upstream Git branch, npm authentication, and the `npm-release` command from
[`rust-release-tools`](https://github.com/raine/rust-release-tools).

```sh
just release          # patch release
just release minor
just release major
just release current  # release the current package version
```

See [`CHANGELOG.md`](CHANGELOG.md) for release history.

## License

[MIT](LICENSE)

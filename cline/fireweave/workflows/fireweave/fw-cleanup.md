# cleanup

> Local cleanup for FireWeave Rollouts. Lists the control points fw-server calls ready for this branch, shows where each one still sits in this branch, and for the ones the user picks retires the manifest on this branch (`fw manifest retire`; the retiring manifest lands when the cleanup merges into each environment branch), removes one path in the code (the old one when the rollout is Stable and the new one is kept; the new one when it was cancelled and the old one is kept), or puts the value that all users have in place of the control point, syncs and verifies. Leaves the change in the working tree for the user to commit. Use when the user asks to "clean up old flags", "retire stable rollouts", "remove dead feature flags", or invokes `/fireweave:cleanup`.
>
> _User-triggered (Cline does not auto-activate workflows). Run with `/fw-cleanup.md`._

> Interaction: gate each decision with `ask_followup_question` (one question per call; supply an `<options>` array). For multi-question groups, ask sequentially.

# Cleanup (remove control points that are ready for this branch)

A control point is ready to clean when **fw-server says so for the branch
you have open**. It is ready in one of three directions: its rollout is Stable
(`keep-new`: the new path stays), it was cancelled (`keep-old`: the old path
stays and the new one goes), or it gives a text, a number or JSON
(`keep-value`: the value that all users have stays, and it can be different from
the default in the code).

- A branch an environment deploys is judged by that environment, then every
  later environment reached by promotion (it shares the branch, or it has no
  branch of its own). A later environment with its own branch is not
  judged here (the last point below). Staging on `staging` can be ready while production on `main` is
  still ramping.
- Several environments that share one branch are judged together. One that is
  not finished keeps the key off the list.
- A branch that deploys nowhere, such as a cleanup branch, is ready when
  any environment's own branch is finished. A project with no exact branch is
  judged by every environment.
- A cleanup ends the feature. A later environment with its own branch that has
  not ramped the key is never promoted to; the merge into its branch ships the
  new code there at 100%. Tell the user so before you change code; the
  **FireWeave — cleanup** check on the pull request names those environments
  (a `cleanup-unramped` warning). One where the key is still ramping fails the
  cleanup check on that merge until its rollout finishes.

The edit stays on the branch they have open: it changes code, retires the
manifest on this branch, and leaves the change in the working tree. The user
reviews and commits it; nothing is committed or pushed for them.

## Running FireWeave's tools (`fw tool`)

This skill runs FireWeave's tools through the `fw` CLI in your shell, as `fw tool <name>`. There is no FireWeave MCP server.

- **Which `fw`.** Run `command -v fw`; when it prints nothing, use `~/.fireweave/bin/fw` (`fw.exe` on Windows) if that file exists. Then run `fw tool list --json`: its `binary.realpath` is the `fw` that answered. When that is not the installed FireWeave binary (`~/.fireweave/bin/fw`, or wherever the user installed it), stop and say which `fw` is first on `PATH`.
- **Input.** Write the tool's input as one JSON object to `.fireweave/tmp/<name>.json` with your file-editing tool, then run `fw tool <name> --input-file .fireweave/tmp/<name>.json` from the repository root. A tool that needs no input runs as `fw tool <name>`. Leave `cwd` out: `fw tool` takes it from the shell's directory, clamped to the repository. `.fireweave/.gitignore` ignores `tmp/`; add that line when it is missing.
- **Output.** One JSON envelope, `{ "status", "exitCode", "reason"?, "result"? }`; `result` is the tool's own answer. Exit `0` ok · `1` refused · `2` bad input · `3` auth (`fw login`) · `4` upgrade (`fw self-update`) · `5` unavailable (retry later). A refusal never exits 0.
- **Plain commands.** One `fw …` command per shell call, and each `fw tool` command on its own (FireWeave's hook refuses one joined to anything else); other commands may form a plain `&&` chain: no redirection, no heredocs, no `$(…)`, no `VAR=` prefixes, no globs, and never `fw api`. Hosts pre-approve plain `fw tool`, `fw status` and `fw sync` commands; `fw manifest …`, `fw login` and `fw select-project` ask the user first.

## Step 0 — `fw`, auth and the repo binding (fail closed, allowlist)

### Step 0.0 — `fw` reaches FireWeave from this shell (fail closed)

<!-- fw-step0 -->
<!-- The same text in initialise, adopt, add-surface, cleanup and migrate-harness. Edit it in initialise, then run `bun run gen:setup-templates` in packages/rollout-tools. -->

Run these from this shell, in this order, not from what an earlier session saw. Stop at the first one that fails: **PARK, writing nothing,** and say which case it is.

1. **Which `fw`: `$FW`.** Read `.fireweave/local.json`. When it has a `cliPath` that is an absolute path to an executable file (`test -x <cliPath>`), `$FW` is that path; otherwise `$FW` is `fw`, found as **Which `fw`** says. Every `fw …` command this skill names runs as `$FW …`. `$FW` is a placeholder, never a shell variable: type the path itself.
2. **The tools are there.** `$FW tool list --json` lists every tool this skill's **Tool manifest** names.
3. **Signed in.** `$FW tool ensure-auth` exits `0`.
4. **FireWeave is on for coding agents here.** `$FW tool agent-context`. From here on `$FW` is its `result.cli`. On `result.state`:
   - `on` → continue. When `result.enforced` is `true`, say so: this project requires FireWeave for coding agents, so `fw agents off` cannot switch it off here.
   - `off` → **stop, writing nothing,** and tell the user: _"FireWeave is switched off for coding agents in this repository on this machine. Run `fw agents on` in a terminal, then run this skill again."_ Never switch it on yourself.
   - `sign-in` or `ask` → `fw login` in a terminal, then run this skill again.
   - `silent` → this repository is not bound to a FireWeave project (`result.reason` `not-fireweave-repo`), or `.fireweave/project.json` is not valid JSON (`invalid-project-json`): run `fw init` in this repository first, then this skill again.
5. **Bound.** `result.repo_binding.bound` from step 3 is `true`; otherwise run `fw init` in this repository first, then this skill again. Never bind it yourself.

| What happened                                                                              | Tell the user                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fw` is not found (see **Which `fw`**)                                                     | install the `fw` CLI (`docs/install.md`), then run `fw plugins install fireweave`: it installs FireWeave's skills and the allow rule that lets this agent run `fw`. Then run this skill again                                   |
| `$FW tool list --json` lacks a tool this skill's **Tool manifest** names                   | this `fw` is older than the skill: `fw self-update`, then `fw plugins install fireweave`                                                                                                                                        |
| `$FW tool ensure-auth` exits `5`, or its `result.create_permission.cause` is `unreachable` | this shell cannot reach FireWeave: it is sandboxed or offline. `fw plugins install fireweave` writes this agent's allow rule for `fw`, which lets `fw` reach FireWeave from a sandboxed shell; or run where the network is open |
| `$FW tool ensure-auth` exits `3`                                                           | `fw login`, then run this skill again                                                                                                                                                                                           |

<!-- /fw-step0 -->

### Step 0.1 — the repo binding

Read `result.repo_binding` from the same `fw tool ensure-auth` envelope.
Continue **ONLY** when `repo_binding.bound === true` **and**
`repo_binding.orgMatch !== false`. Missing / undefined `repo_binding` → PARK
as unbound. On `orgMatch: false`: switch profile (`fw profile use`) or, when
the bind is stale, `fw select-project` (it asks first) — do not blindly rebind.
**Do not write FireWeave files while unbound.** A profile alone does NOT mean
this repo is bound to a project.

## Steps

### Step 1 — Control points ready for this branch

Run `fw tool find-cleanup-candidates`. It sends the checked-out branch and does no environment mapping of its own. fw-server returns the keys that are ready to remove for that branch. For each, the tool reports where its `@fireweave-controlpoint` anchors sit in this branch and which live manifest declares it. An `fw` that does not send the checked-out branch is older than this skill: `fw self-update`, then `fw plugins install fireweave`. The manifests come from the **shipped set** through the FireWeave seam (fw-server → `.fireweave/.cache/` projection), with retiring manifests already applied — **never a listing of `.fireweave/rollout-ready/`**.

- `result.candidates[]`: `flagKey`, `rolloutName`, `direction` (`keep-new`, `keep-old` or `keep-value`), `stableAt` (`keep-new`), `cancelledAt` (`keep-old`) or `kind`, `keepValue` and sometimes `hasExcludeList` (`keep-value`), `anchors` (`file`, `line`), `feature` / `changeId` / `stampId` of the declaring manifest (`null` when no live manifest declares it) and `readyIn`, the environments the key is ready in, in promotion order. In a shared repository (one bound to several projects), each candidate also carries `projectId`, the project the key is ready in, and `alsoReadyIn` when other projects call the same key ready.
- **Every candidate carries `readyIn`.** A candidate without it came from an `fw` older than this skill, which lists every stable key whether it is ready here or not. Stop, writing nothing: `fw self-update`, then `fw plugins install fireweave`, then run this skill again.
- **Every candidate carries `direction`.** A candidate without it came from an `fw` older than this skill, which does not know cancelled control points. Stop, writing nothing: `fw self-update`, then `fw plugins install fireweave`, then run this skill again.
- `result.waiting[]`, when present: control points with a value whose cleanup must wait, each with `flagKey`, `cause` and `environment`. `values-differ`: users in that environment have a different value; it can be cleaned when the rollout there is Stable or cancelled. With `kind`, the control point has that different type there, and waiting does not help: if no rollout with the new type started, change the type back in the code; if one started, keep this control point in the code and use a control point with a new name for the new type. `parent-not-cleaned`: the cleanup of its parent must merge first and keep the new code. With `cleaned: "keep-old"`, that cleanup kept the old code: bring the parent back, or cancel the rollout of this control point in FireWeave. `projects-differ`: two projects of this repository have different values for it, so waiting does not help: tell the user to give both the same value in FireWeave first. Do not clean one, and do not choose a value for it.
- A control point with "Exclude from cleanup" on in FireWeave is not listed. Do not look for others in the code.
- `result.alreadyGone[]`: ready for this branch, but no anchor and no live manifest here. Nothing to do in this branch.
- **Read `absence` before `candidates`.** When the shipped set could not be read, the result carries `absence` + `absenceFix` and `feature` is `null` on every candidate: `not-fetched` → `fw sync`, then run the tool again; `not-authorized` → the manifests are **withheld, not absent**; `server-unavailable` → retry. Never retire with an absence open.
- A refusal (no project bound, or fw-server's ready list could not be read) stops the skill; say why. An fw-server too old for per-branch readiness is refused too: ask the operator to upgrade fw-server.

### Step 2 — Show and pick

Show one row per candidate: key · direction (`keep-new`: "keep the new path", `keep-old`: "keep the old path", `keep-value`: "keep the value `<keepValue>`") · stable since (`stableAt`) or cancelled at (`cancelledAt`), when there is one · rollout · ready in (`readyIn`) · `file:line` of each anchor. List `alreadyGone` under **Already gone from this branch**, and `waiting` under **Must wait**, with the cause. Ask which candidates to clean (`ask_followup_question`, several allowed). Clean only the ones picked.

### Step 3 — Retire the manifest

When the candidate has a `feature` that shipped, run `fw manifest retire --feature <feature> --branch <this branch> --json` → `POST /v1/repo-manifests/retire`. When the candidate carries `projectId` (a shared repository), add `--project <projectId>`: `fw manifest retire --feature <feature> --branch <this branch> --project <projectId> --json`, and run it once more with `--project` set to each id in `alsoReadyIn`. Without `--project`, `fw` refuses there, because it will not guess the project. It is a typed command, not an `fw tool`, so the host asks the user before it runs. **There is no `_archive/` directory and no stamp file to move** — archival is a `status` on a server row, and change stamps are archived with the manifest in the same transaction (M2). The retiring manifest is branch-scoped by design. Idempotent: a second call returns `already-retiring`, which is a success. `404 MANIFEST_NOT_SHIPPED` means nothing shipped this feature — do **not** "fix" it by authoring or archiving something else. `409 CLEANUP_NOT_READY` means a rollout is not finished: the message names each environment that is not. Leave that key out of Step 4, so its code stays untouched, tell the user why, and go on with the others. Do not retire a different feature and do not edit the code to force it. With no `feature` (and no `absence`), there is no manifest to retire: the code edit is the whole cleanup. **FireWeave — cleanup** does not ask for a retiring manifest, or a finished rollout, for a key no shipped manifest declared. Deleting its anchor is enough, and the check passes. A key a shipped manifest still declares stays red until this retire exists and those rollouts have ended (Stable or cancelled).

### Step 4 — Remove one path

For each picked key, at every anchor, by its `direction`:

- `keep-new`:
  - Keep the path the code takes when the control point is **on** (the new path).
  - Delete the control-point check, the old path, and the `@fireweave-controlpoint <key>` anchor comment.
  - Delete code that only the old path used, when nothing else uses it.
- `keep-old` (the rollout was cancelled, so the new path never reached everyone):
  - Keep the path the code takes when the control point is **off** (the old path).
  - Delete the control-point check, the new path, and the `@fireweave-controlpoint <key>` anchor comment.
  - Delete code, tests, metrics and config that only the new path used, when nothing else uses them.
- `keep-value` (there is one code path, and it reads a value):
  - Replace the read operation with `<keepValue>`, then delete the anchor and the control-point entry. With `keepValue` 50, `getNumberValue("checkout.max-items", 20)` becomes `50`.
  - Write `keepValue` exactly as the tool gives it, not the default in the code: that default is often older than what users have.
  - With `hasExcludeList`, some users are in an exclude list and have a different value now. Tell the user before you edit: those users change to `<keepValue>` with this cleanup.
- `keep-new` or `keep-old`, but the code at the anchor reads a text, a number or JSON (an older fw-server sends this): do not change the code. Say which default the code has and ask the user which value all users have now. Keep the value that they give.

For each direction:

- Drop the key's entry from the surface's control-points file, and the change's `stampId` from the surface's stamps (`FW_STAMPS` / `.fireweave/stamps.<ext>`).
- Fix the tests that exercised the removed path or switched the control point.

Leave unrelated code alone.

Then run `fw sync`, so this branch's view drops the retired manifest.

### Step 5 — Verify

- `fw tool find-cleanup-candidates` again: each cleaned key is now in `alreadyGone`.
- **FireWeave — cleanup** passes. A key a shipped manifest still declares stays red until Step 3 retired it and every environment the base branch serves has ended (Stable or cancelled). A key no shipped manifest declared passes once its anchor is gone.
- `fw tool reconcile` with `{ "phase": "build" }` passes. A block naming a cleaned key means an anchor, a manifest or a stamp was left behind: go back to Step 3 or 4.
- Run the repository's own checks on the touched files (its typecheck, lint and tests).

Leave the change in the working tree and tell the user what changed; they commit it. The pull request description you write states the direction in one line per key: "Stable: the new path is kept", "Cancelled: the old path is kept" or "The value that users have is kept: `<keepValue>`".

### Step 6 — The merge into each environment branch lands the retiring manifest

The retiring manifest shadows the shipped contract **in this branch's view only**. That is deliberate: an immediate global archive would orphan `main`'s still-present `// @fireweave-controlpoint` anchors, blocking every gate on every other branch for a cleanup that has not merged and may never merge. Open the cleanup's pull request into the branch of an environment in the key's `readyIn`; the first is the earliest. A pull request into another environment branch is checked against that branch's own environments, and stays red until they are ready. **The merge into each environment branch lands the retiring manifest** (F2): with one shared branch that merge archives the shipped manifest and its stamps; with a branch per environment, each merge records its environments and the last one archives. There is nothing to call — no registration naming the feature and no promote. **Do not chase the archive by hand** and do not reach for `fw manifest archive` (the break-glass) to shortcut it — that route is immediate and global, and it is exactly what this two-step exists to avoid.

Every clarification uses `ask_followup_question`.

## Do not

- Replace a value with the default in the code when the tool gives a `keepValue`.
- Clean a key the tool left off, even one marked stable. It is not ready for this branch.
- Delete or move a manifest file, or create an `_archive/` directory — neither has a successor; retirement is a server transition.
- Delete a change-stamp file. Stamps live in `change_stamps` and are archived with the manifest.
- Remove a `FW_STAMPS` line instead of retiring: the stamp line goes in the same change as `fw manifest retire`, never alone.
- Archive globally (`fw manifest archive --shipped`) as a shortcut for retire → merge.
- Commit or push for the user.

## Tool manifest

Every `fw tool` this skill runs; Step 0.0 checks each one is in `fw tool list --json`.

```json
{
  "SKILL_EXPECTED_TOOL_MANIFEST": [
    { "name": "ensure-auth", "via": "fw tool" },
    { "name": "agent-context", "via": "fw tool" },
    { "name": "find-cleanup-candidates", "via": "fw tool" },
    { "name": "reconcile", "via": "fw tool" }
  ]
}
```

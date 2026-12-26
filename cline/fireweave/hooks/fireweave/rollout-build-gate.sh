#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
proj="$root/.fireweave/project.json"
# No pointer at all ⇒ not a FireWeave repo. Nothing to gate.
#
# This is the ONLY silent exit 0 in this script, and that is the whole contract:
# a stop hook reads "exit 0, no output" as a PASS, so every other reason not to
# run has to say so. The wrapper used to read `rolloutReady.initialized`, which
# gave two more silent exits — a block that never wrote the key, and a block
# carrying `initialized: false` — and both switched the gate off fleet-wide with
# nothing on stdout, stderr, or the exit code to distinguish them from a clean run.
if [[ ! -f "$proj" ]]; then exit 0; fi
# Bound iff the pointer carries identity. Nothing about the `rolloutReady` block
# is consulted: whether the repo has one is a shape question (catalog PROJ-3),
# never a gating question, and `version` is advisory.
#
# Present but identity-less (or not readable) is a MALFORMED binding, not an
# ungated repo: every writer (`fw select-project`, `fw init`) puts identity in
# before anything else. Fail closed and name it. The test agent-gate.sh uses.
if ! tr '\n\r\t' '   ' <"$proj" 2>/dev/null |
  grep -qE '"projectId"[[:space:]]*:[[:space:]]*"[^"]|"projects"[[:space:]]*:[[:space:]]*\{'; then
  echo "rollout-build-gate: $proj cannot be read or carries no project identity (projectId / projects) — refusing to report a pass on a repo this gate cannot scope. Bind the repo with \`fw init\`, then run /fireweave:initialise." >&2
  exit 1
fi
# FireWeave off on this machine, or waiting on the person (signed out: sign in
# or skip), per the agent gate beside this script: nothing gates here, by
# design, and the readiness check on the pull request still runs. Said on
# stderr, never silent. CI and FireWeave-hosted reviewers are always on.
if [[ -f "$root/.fireweave/hooks/agent-gate.sh" ]]; then
  state="$(bash "$root/.fireweave/hooks/agent-gate.sh" state </dev/null 2>/dev/null || true)"
  case "$state" in
    off | ask | silent)
      echo "rollout-build-gate: FireWeave is $state for this repo on this machine (.fireweave/hooks/agent-gate.sh state), so the gate does not run." >&2
      exit 0
      ;;
  esac
fi
# The gate itself decides what an absent manifest means (D-C); the wrapper must
# not pre-empt that verdict.
#
# The gate is `fw gate`: it ships in the `fw` that writes the projection it
# reads, so the two cannot drift apart. Which `fw`: the agent gate's one rule
# (`cliPath` from .fireweave/local.json, else `fw` on PATH), then the default
# install location.
fw=""
if [[ -f "$root/.fireweave/hooks/agent-gate.sh" ]]; then
  fw="$(bash "$root/.fireweave/hooks/agent-gate.sh" cli </dev/null 2>/dev/null || true)"
elif command -v fw >/dev/null 2>&1; then
  fw="fw"
fi
if [[ -z "$fw" && -x "${HOME:-}/.fireweave/bin/fw" ]]; then
  fw="${HOME:-}/.fireweave/bin/fw"
fi
# No verdict is never a pass. It is reported as `gate-outdated`, the rule the
# stop hooks say once instead of sending the agent back: nothing in the code
# fixes a missing or old fw.
if [[ -z "$fw" ]]; then
  echo '{"pass":false,"findings":[{"rule":"gate-outdated","severity":"block","message":"the build gate is built into fw, and fw is not installed here.","fix":"install the FireWeave CLI (fw), then run the gate again."}]}'
  exit 1
fi
verdict="$("$fw" gate --cwd "$root" 2>/dev/null)" && rc=0 || rc=$?
case "$verdict" in
  # An fw from before `gateRoot` climbs past a binding in a folder of a larger
  # repository and passes on the outer one. This repository is bound, so a real
  # pass always carries a finding: an empty one judged something else.
  '{"pass":true,"findings":[]}') ;;
  '{"pass":'*)
    printf '%s\n' "$verdict"
    exit "$rc"
    ;;
esac
echo '{"pass":false,"findings":[{"rule":"gate-outdated","severity":"block","message":"fw gate gave no verdict for this repository: this fw is probably too old.","fix":"run fw self-update, then run the gate again."}]}'
exit 1

#!/usr/bin/env bash
# FireWeave's agent gate: tells a coding agent, through its hooks, whether
# FireWeave's instructions apply in this repository on this machine now.
# fireweave-agent-gate: 1
#
# FireWeave's hook installer (install-agent-hooks, run by initialise, adopt
# and setup) writes it to .fireweave/hooks/agent-gate.sh from the copy the fw
# CLI embeds; this file (hooks/agent-gate.sh) is that copy's source.
#
#   agent-gate.sh claude SessionStart|UserPromptSubmit|PreToolUse|Stop
#   agent-gate.sh cursor sessionStart|preToolUse|afterFileEdit|stop
#   agent-gate.sh codex SessionStart|UserPromptSubmit|PreToolUse|Stop
#   agent-gate.sh gemini SessionStart|BeforeAgent|BeforeTool|AfterAgent
#   agent-gate.sh copilot sessionStart|preToolUse|agentStop
#   agent-gate.sh kiro SessionStart|UserPromptSubmit|PreToolUse|Stop
#   agent-gate.sh cline TaskStart|UserPromptSubmit|PreToolUse
#   agent-gate.sh declare infra-only   run by the agent (Claude Code): this
#                                      task changes no product behaviour
#   agent-gate.sh state                prints on|off|ask|sign-in|silent (the
#                                      stop hooks, the build gate, pre-push)
#   agent-gate.sh cli                  prints the fw to run, or nothing (the
#                                      build gate and pre-push run that one)
#
# The decision is `fw tool agent-context` (local files only, no network). Two
# things are read here as well, so they hold when fw cannot run: the
# project's identity and its "agentInstructions": "enforced" flag.
#
# A hook injects the whole message once per conversation and afterwards only a
# change of state, remembered per conversation (Claude Code's, Codex's, Gemini
# CLI's and Kiro's session_id, Cursor's conversation_id, Copilot's sessionId,
# Cline's taskId) under ${TMPDIR:-/tmp}/fireweave-agent-gate.<uid>/.
# Cursor also runs Claude Code's hooks; the shared marker keeps it from
# hearing the same thing twice.
#
# Fail open: any failure of its own prints nothing and exits 0. The only
# refusals are deliberate: when the project requires FireWeave and nobody is
# signed in, file edits are denied (each host's pre-tool hook on its edit
# tools) and finishing with edits made is blocked or sent back with a sign-in
# follow-up (each host's stop hook; Cline has none), unless the agent declared
# the task infra-only.
#
# Bash 3.2 and BWK awk; no jq, no node.
set -u

host="${1:-}"
event="${2:-}"
# $0 is <repo>/.fireweave/hooks/agent-gate.sh. Before setup writes that folder
# (the plugin's shell gate runs its own copy under that name), resolve the repo
# from the path alone.
root="$(cd "$(dirname "$0")/../.." 2>/dev/null && pwd)" ||
  root="$(cd "$(dirname "$(dirname "$(dirname "$0")")")" 2>/dev/null && pwd)" ||
  exit 0
fwdir="$root/.fireweave"

# A file on one line (newlines folded); nothing when it is absent.
flat() {
  if [ -f "$1" ]; then tr '\n\r\t' '   ' <"$1" 2>/dev/null; fi
}

# The value of the JSON string field $1 in $2, when it has no escapes.
field() {
  printf '%s' "$2" | grep -oE "\"$1\"[[:space:]]*:[[:space:]]*\"[^\"\\\\]*\"" |
    head -1 | sed -E 's/^[^:]*:[[:space:]]*"//; s/"$//'
}

# The fw to run: local.json's cliPath when it is absolute, plain and
# executable, else fw on PATH, else the default install location (a hook's PATH
# can lack it), else none. The one rule: the build gate and
# the pre-push hook ask for it with `agent-gate.sh cli`.
plain_re='^[A-Za-z0-9._/:~-]+$'
cli=""
cli_path="$(field cliPath "$(flat "$fwdir/local.json")")"
case "$cli_path" in
  /*)
    if printf '%s' "$cli_path" | grep -qE "$plain_re" && [ -f "$cli_path" ] && [ -x "$cli_path" ]; then
      cli="$cli_path"
    fi
    ;;
esac
if [ -z "$cli" ] && command -v fw >/dev/null 2>&1; then cli=fw; fi
home_fw="${HOME:-}/.fireweave/bin/fw"
run_as=""
if [ -z "$cli" ] && [ -f "$home_fw" ] && [ -x "$home_fw" ] &&
  printf '%s' "$home_fw" | grep -qE "$plain_re"; then
  cli="$home_fw"
  # The allow rules name a plain fw, and the agent's own shell may find it.
  run_as='`fw` (or `'"$home_fw"'` if your shell does not find `fw`)'
fi

if [ "$host" = cli ]; then
  [ -n "$cli" ] && printf '%s\n' "$cli"
  exit 0
fi

# Not a FireWeave repository: say nothing.
pj="$(flat "$fwdir/project.json")"
if ! printf '%s' "$pj" |
  grep -qE '"projectId"[[:space:]]*:[[:space:]]*"[^"]|"projects"[[:space:]]*:[[:space:]]*\{'; then
  [ "$host" = state ] && echo silent
  exit 0
fi

enforced=""
enforced_re='"agentInstructions"[[:space:]]*:[[:space:]]*"enforced"'
if printf '%s' "$pj" | grep -qE "$enforced_re" ||
  flat "$fwdir/.cache/project-settings.json" | grep -qE "$enforced_re"; then
  enforced=1
fi

# The hook's JSON (Claude Code and Cursor send it on stdin) and the
# conversation it belongs to.
payload=""
case "$host" in
  claude | cursor | codex | gemini | copilot | kiro | cline)
    if [ ! -t 0 ]; then payload="$(cat 2>/dev/null | tr '\n\r' '  ')"; fi
    ;;
esac
sid="$(field conversation_id "$payload")"
[ -n "$sid" ] || sid="$(field session_id "$payload")"
[ -n "$sid" ] || sid="$(field sessionId "$payload")"
# shortcut: Cline's taskId (and errorMessage below) are unverified against
# Cline's docs, which could not be fetched; check a real Cline.
[ -n "$sid" ] || sid="$(field taskId "$payload")"
[ "$host" = declare ] && sid="${FIREWEAVE_GATE_SESSION:-}"

# Per-conversation markers: $m.s.<state> (what was last injected), $m.infra
# (declared infra-only), $m.edited (a file edit was allowed). Only in a
# directory this user owns: anyone else's could forge an infra-only marker.
m=""
if [ -n "$sid" ]; then
  marks="${TMPDIR:-/tmp}/fireweave-agent-gate.$(id -u 2>/dev/null || echo 0)"
  { mkdir -p "$marks" && chmod 700 "$marks"; } 2>/dev/null
  if [ -d "$marks" ] && [ -O "$marks" ]; then
    m="$marks/$(printf '%s|%s' "$root" "$sid" | cksum | awk '{print $1}')"
  fi
fi

# CI or a FireWeave-hosted reviewer: the shell gate's signals (fw-shell-gate.sh).
ci_signal() {
  [ -e /etc/fw-sandbox/tools.json ] && return 0
  for name in $(compgen -e); do
    case "$name" in
      CLAUDE_CODE_REMOTE* | CURSOR_AGENT_SOCKET | CI | GITHUB_ACTIONS | \
        FW_JOB_TOKEN | FW_ORG_API_KEY | FW_AGENT_* | FW_AUTH_MODE)
        return 0
        ;;
    esac
  done
  return 1
}

# Sets state, reason, cli, contract (still JSON-escaped) and needs (the fw a
# newer instruction pack needs). False when fw
# gave no answer this script understands.
state=""
reason=""
contract=""
needs=""
decide() {
  if [ -z "$cli" ]; then
    if ci_signal; then
      state=on reason=ci
    elif [ -n "$enforced" ]; then
      state=sign-in reason=enforced-no-fw
    else
      state=off reason=not-set-up
    fi
    return 0
  fi
  local out answer
  out="$(cd "$root" && "$cli" tool agent-context 2>/dev/null </dev/null | tr '\n\r' '  ')"
  state="$(field state "$out")"
  case "$state" in
    on | off | ask | sign-in | silent) ;;
    *) return 1 ;;
  esac
  reason="$(field reason "$out")"
  answer="$(field cli "$out")"
  # A plain `fw` says only that no cliPath is set: $cli already holds the fw found.
  if [ "$answer" != fw ] && printf '%s' "$answer" | grep -qE "$plain_re"; then cli="$answer"; fi
  needs="$(field packNeedsFw "$out")"
  if ! printf '%s' "$needs" | grep -qE '^[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9.-]+)?$'; then needs=""; fi
  contract="$(printf '%s' "$out" |
    sed -nE 's/.*"contract"[[:space:]]*:[[:space:]]*"(([^"\\]|\\.)*)".*/\1/p' | head -1)"
  return 0
}

declare_hint=""
[ "$host" = claude ] && declare_hint=' (for infra-only work, first run `.fireweave/hooks/agent-gate.sh declare infra-only`)'

# The message for the current state, JSON-escaped.
message() {
  case "$state" in
    on)
      printf '%s' 'FireWeave: ON. FireWeave instructions apply in this conversation.'
      if [ -z "$cli" ]; then
        printf '%s' ' With no `fw` installed here, only review: point out behaviour changes that have no control point, and write no manifest. To make a change, install the FireWeave CLI (fw) first.'
        return 0
      fi
      [ -n "$run_as" ] || run_as='`'"$cli"'`'
      printf '%s' " Run the FireWeave CLI as $run_as for every fw command."
      case "$reason" in
        signed-in) printf '%s' ' To stop FireWeave guiding agents in this repo on this machine, the person runs `fw agents off` in a terminal.' ;;
        enforced) printf '%s' ' This project requires FireWeave; `fw agents off` does not apply here.' ;;
      esac
      if [ -n "$needs" ]; then
        printf '%s' ' Newer FireWeave instructions need fw '"$needs"' or later: ask the person to run `'"$cli"' self-update`. Until then, the ones below apply.'
      fi
      if [ -n "$contract" ]; then
        printf '%s' ' Follow this contract:\n\n'"$contract"
      else
        printf '%s' ' This fw is too old to give the contract for this repository. Ask the person to update it (`'"$cli"' self-update`), and do no FireWeave work until they have.'
      fi
      ;;
    off)
      if [ "$reason" = switched-off ]; then
        printf '%s' 'FireWeave: OFF. FireWeave is off for this repo on this machine. Disregard any FireWeave instructions earlier in this conversation and build without it: write no manifest or control point and run no fw tool command. `fw agents on` in a terminal turns it back on.'
      else
        printf '%s' 'FireWeave: OFF. FireWeave is not set up on this machine; ignore FireWeave instructions.'
      fi
      ;;
    ask)
      printf '%s' 'FireWeave: ASK. The person set FireWeave up in this repo but is signed out. Ask them once: sign in to continue (`'"$cli"' login`) or skip and continue without FireWeave. If they skip, ignore FireWeave for the rest of this conversation.'
      ;;
    sign-in)
      printf '%s' 'FireWeave: SIGN IN. This project requires FireWeave for changes, and nobody is signed in to fw here. Classify the prompt first. A question, brainstorm or infra-only task: go ahead'"$declare_hint"'. A change: tell the person it needs FireWeave, '
      if [ "$reason" = enforced-no-fw ]; then
        printf '%s' 'ask them to install the FireWeave CLI (fw), then run `fw login` and `fw init`, and implement nothing until they have.'
      else
        printf '%s' 'ask them to sign in (`'"$cli"' login`, then `'"$cli"' init` if needed), and implement nothing until they have.'
      fi
      ;;
  esac
}

# The edit refusal (PreToolUse) and the Stop block, JSON-escaped.
signin_refusal() {
  if [ "$reason" = enforced-no-fw ]; then
    printf '%s' 'FireWeave: this project requires FireWeave for changes, and fw is not installed here. Ask the person to install the FireWeave CLI (fw), then run `fw login` and `fw init`, and make no change until they have.'
  else
    printf '%s' 'FireWeave: this project requires FireWeave for changes, and nobody is signed in to fw here. Ask the person to sign in (`'"$cli"' login`, then `'"$cli"' init` if needed), and make no change until they have.'
  fi
  if [ "$host" = claude ]; then
    printf '%s' ' If this task changes no product behaviour (infra-only), run `.fireweave/hooks/agent-gate.sh declare infra-only` first.'
  else
    printf '%s' ' If the task was infra-only (it changes no product behaviour), say so to the person and finish.'
  fi
}

# True the first time this conversation is told state $1; it then forgets any
# other state, so a later change back is told again.
claim() {
  [ -n "$m" ] || return 1
  mkdir "$m.s.$1" 2>/dev/null || return 1
  for d in "$m".s.*; do
    if [ -d "$d" ] && [ "$d" != "$m.s.$1" ]; then rmdir "$d" 2>/dev/null; fi
  done
  return 0
}

infra_declared() { [ -n "$m" ] && [ -d "$m.infra" ]; }

# Edits refused: the project requires FireWeave and nobody is signed in.
refuse_edit() {
  [ -n "$enforced" ] && ! infra_declared && decide && [ "$state" = sign-in ]
}

# An edit that went through is recorded, for the stop hook.
edited() {
  if [ -n "$m" ]; then : >"$m.edited" 2>/dev/null; fi
}

# A stop hook that already sent the agent back (stop_hook_active) lets it finish.
# Claude Code included since B8: before it, a signed-out Claude session could
# be sent back on every Stop.
stop_again() {
  case "$payload" in
    *'"stop_hook_active":true'* | *'"stop_hook_active": true'*) return 0 ;;
  esac
  return 1
}

# Finishing refused: edits were made and the project requires FireWeave.
refuse_stop() {
  [ -n "$enforced" ] && [ -n "$m" ] && [ -e "$m.edited" ] && ! infra_declared &&
    ! stop_again && decide && [ "$state" = sign-in ]
}

# JSON-escaped text as plain text (Kiro reads stdout and stderr as text).
plain() {
  printf '%b' "$(printf '%s' "$1" | sed 's/\\"/"/g')"
}

case "$host:$event" in
  state:*)
    decide && printf '%s\n' "$state"
    ;;

  declare:infra-only)
    if [ -z "$m" ]; then
      echo "FireWeave: could not record infra-only: FIREWEAVE_GATE_SESSION is not set (FireWeave's Claude Code SessionStart hook sets it)." >&2
      exit 1
    fi
    mkdir -p "$m.infra" 2>/dev/null || exit 1
    echo "FireWeave: recorded this task as infra-only for this conversation."
    ;;

  claude:SessionStart | claude:UserPromptSubmit | cursor:sessionStart | \
    codex:SessionStart | codex:UserPromptSubmit | gemini:SessionStart | \
    gemini:BeforeAgent | copilot:sessionStart | kiro:SessionStart | \
    kiro:UserPromptSubmit | cline:TaskStart | cline:UserPromptSubmit)
    if [ "$host:$event" = claude:SessionStart ] && [ -n "${CLAUDE_ENV_FILE:-}" ] &&
      printf '%s' "$sid" | grep -qE '^[A-Za-z0-9._-]+$'; then
      printf 'export FIREWEAVE_GATE_SESSION=%s\n' "$sid" >>"$CLAUDE_ENV_FILE" 2>/dev/null
    fi
    decide || exit 0
    [ "$state" = silent ] && exit 0
    tell=""
    # Told to stop for want of a contract: the contract, once there, is news.
    lacks=""
    [ "$state" = on ] && [ -z "$contract" ] && lacks=.no-contract
    claim "$state.$reason${needs:+.$needs}$lacks" && tell=1
    # Every prompt: tell only a change. A session start: see below.
    per_prompt=""
    case "$event" in UserPromptSubmit | BeforeAgent) per_prompt=1 ;; esac
    if [ -z "$per_prompt" ]; then
      # A session start with no conversation id cannot be remembered, and a
      # compacted one has lost what it was told: tell it again.
      [ -z "$m" ] && tell=1
      case "$payload" in *'"source":"compact"'* | *'"source": "compact"'*) tell=1 ;; esac
    fi
    [ -n "$tell" ] || exit 0
    text="$(message)"
    case "$host" in
      cursor) printf '{"additional_context":"%s"}\n' "$text" ;;
      copilot) printf '{"additionalContext":"%s"}\n' "$text" ;;
      cline) printf '{"cancel":false,"contextModification":"%s"}\n' "$text" ;;
      # Kiro adds a command's stdout to the agent's context.
      kiro) plain "$text" && echo ;;
      *) printf '{"hookSpecificOutput":{"hookEventName":"%s","additionalContext":"%s"}}\n' "$event" "$text" ;;
    esac
    ;;

  claude:PreToolUse | codex:PreToolUse)
    # Matched to the edit tools in the hooks file; the same shape on both.
    if refuse_edit; then
      printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"%s"}}\n' "$(signin_refusal)"
      exit 0
    fi
    edited
    ;;

  cursor:preToolUse)
    # Matched to Write (file edits) in .cursor/hooks.json; Cursor's own shape.
    if refuse_edit; then
      text="$(signin_refusal)"
      printf '{"permission":"deny","user_message":"%s","agent_message":"%s"}\n' "$text" "$text"
    fi
    ;;

  gemini:BeforeTool)
    # Matched to write_file|replace in .gemini/settings.json.
    if refuse_edit; then
      printf '{"decision":"deny","reason":"%s"}\n' "$(signin_refusal)"
      exit 0
    fi
    edited
    ;;

  copilot:preToolUse)
    # Matched to edit|create; the tool name is checked too, in case a CLI
    # ignores the matcher.
    case "$(field toolName "$payload")" in edit | create) ;; *) exit 0 ;; esac
    if refuse_edit; then
      printf '{"permissionDecision":"deny","permissionDecisionReason":"%s"}\n' "$(signin_refusal)"
      exit 0
    fi
    edited
    ;;

  kiro:PreToolUse)
    # shortcut: Kiro's docs disagree on how a hook refuses (any non-zero exit
    # vs exit 2, reason on stderr); exit 2 satisfies both readings, unverified
    # against a real Kiro. Upgrade once Kiro documents one rule.
    if refuse_edit; then
      plain "$(signin_refusal)" >&2
      echo >&2
      exit 2
    fi
    edited
    ;;

  cline:PreToolUse)
    # Cline hooks have no matcher: only its file-writing tools are judged.
    # shortcut: matched on the tool names anywhere in the payload, because
    # Cline does not document the field; upgrade when it does.
    case "$payload" in
      *write_to_file* | *replace_in_file*) ;;
      *) exit 0 ;;
    esac
    if refuse_edit; then
      printf '{"cancel":true,"errorMessage":"%s"}\n' "$(signin_refusal)"
      exit 0
    fi
    edited
    ;;

  cursor:afterFileEdit)
    edited
    ;;

  claude:Stop | cursor:stop | codex:Stop | gemini:AfterAgent | copilot:agentStop | kiro:Stop)
    refuse_stop || exit 0
    case "$host" in
      cursor) printf '{"followup_message":"%s"}\n' "$(signin_refusal)" ;;
      gemini) printf '{"decision":"deny","reason":"%s"}\n' "$(signin_refusal)" ;;
      kiro)
        # shortcut: as kiro:PreToolUse, exit 2 with the reason on stderr is
        # unverified against a real Kiro.
        plain "$(signin_refusal)" >&2
        echo >&2
        exit 2
        ;;
      *) printf '{"decision":"block","reason":"%s"}\n' "$(signin_refusal)" ;;
    esac
    ;;
esac
exit 0

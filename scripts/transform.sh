#!/usr/bin/env bash
# Transform Claude Code canonical source → OpenCode / Codex / pi / Muse / Antigravity / Devin / DSH platform formats.
# Run after any change to .claude/ source files.
#
# Usage:
#   ./scripts/transform.sh                # transform to all platforms
#   ./scripts/transform.sh --opencode     # OpenCode only
#   ./scripts/transform.sh --codex        # Codex only
#   ./scripts/transform.sh --pi           # pi only
#   ./scripts/transform.sh --muse         # Muse only
#   ./scripts/transform.sh --antigravity  # Antigravity only
#   ./scripts/transform.sh --devin        # Devin only
#   ./scripts/transform.sh --dsh          # DSH only

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

CLAUDE_SKILLS="$REPO_ROOT/.claude/skills/autoresearch"
CLAUDE_COMMANDS="$REPO_ROOT/.claude/commands"

DO_OPENCODE=1
DO_CODEX=1
DO_CLAUDE=1
DO_PI=1
DO_MUSE=1
DO_ANTIGRAVITY=1
DO_DEVIN=1
DO_DSH=1

while [[ $# -gt 0 ]]; do
  case "$1" in
    --opencode)    DO_OPENCODE=1; DO_CODEX=0; DO_CLAUDE=0; DO_PI=0; DO_MUSE=0; DO_ANTIGRAVITY=0; DO_DEVIN=0; DO_DSH=0 ;;
    --codex)       DO_OPENCODE=0; DO_CODEX=1; DO_CLAUDE=0; DO_PI=0; DO_MUSE=0; DO_ANTIGRAVITY=0; DO_DEVIN=0; DO_DSH=0 ;;
    --pi)          DO_OPENCODE=0; DO_CODEX=0; DO_CLAUDE=0; DO_PI=1; DO_MUSE=0; DO_ANTIGRAVITY=0; DO_DEVIN=0; DO_DSH=0 ;;
    --muse)        DO_OPENCODE=0; DO_CODEX=0; DO_CLAUDE=0; DO_PI=0; DO_MUSE=1; DO_ANTIGRAVITY=0; DO_DEVIN=0; DO_DSH=0 ;;
    --antigravity) DO_OPENCODE=0; DO_CODEX=0; DO_CLAUDE=0; DO_PI=0; DO_MUSE=0; DO_ANTIGRAVITY=1; DO_DEVIN=0; DO_DSH=0 ;;
    --devin)       DO_OPENCODE=0; DO_CODEX=0; DO_CLAUDE=0; DO_PI=0; DO_MUSE=0; DO_ANTIGRAVITY=0; DO_DEVIN=1; DO_DSH=0 ;;
    --dsh)         DO_OPENCODE=0; DO_CODEX=0; DO_CLAUDE=0; DO_PI=0; DO_MUSE=0; DO_ANTIGRAVITY=0; DO_DEVIN=0; DO_DSH=1 ;;
    -h|--help)     printf 'Usage: %s [--opencode|--codex|--pi|--muse|--antigravity|--devin|--dsh]\n' "$0"; exit 0 ;;
    *)             printf 'Unknown flag: %s\n' "$1" >&2; exit 1 ;;
  esac
  shift
done

die() { printf 'Error: %s\n' "$1" >&2; exit 1; }

strip_host_blocks() {
  local host_tag="$1"
  local file="$2"
  command -v node >/dev/null 2>&1 || die "Node.js is required for strip_host_blocks"
  node -e '
const fs = require("fs");
const hostTag = process.argv[1];
const filePath = process.argv[2];
const raw = fs.readFileSync(filePath, "utf8");
if (!raw.includes("<!--")) {
  process.stdout.write(raw);
  process.exit(0);
}
const hasTrailingNl = raw.endsWith("\n");
const lines = raw.split("\n");
if (hasTrailingNl) lines.pop();

const openRe = /^\s*<!--\s*host:([A-Za-z0-9_,\s-]+)\s*-->\s*$/;
const closeRe = /^\s*<!--\s*\/host\s*-->\s*$/;
const badHostRe = /<!--\s*(?:host:|\/host\b)/;

const stack = [];
const out = [];
let hadHostFence = false;
let strippedAny = false;

for (let i = 0; i < lines.length; i++) {
  const line = lines[i];
  const openMatch = line.match(openRe);
  if (openMatch) {
    hadHostFence = true;
    const hosts = openMatch[1].split(",").map((s) => s.trim()).filter(Boolean);
    if (hosts.length === 0) {
      console.error(`strip_host_blocks: empty host list at ${filePath}:${i + 1}`);
      process.exit(1);
    }
    const parentIncluded = stack.length === 0 ? true : stack[stack.length - 1].included;
    const matches = hosts.includes(hostTag);
    const included = parentIncluded && matches;
    if (!included) strippedAny = true;
    stack.push({ lineNum: i + 1, included });
    continue;
  }
  if (closeRe.test(line)) {
    hadHostFence = true;
    if (stack.length === 0) {
      console.error(`strip_host_blocks: unmatched <!-- /host --> at ${filePath}:${i + 1}`);
      process.exit(1);
    }
    stack.pop();
    continue;
  }
  if (badHostRe.test(line)) {
    console.error(`strip_host_blocks: malformed host fence at ${filePath}:${i + 1}: ${line}`);
    process.exit(1);
  }
  const included = stack.length === 0 ? true : stack[stack.length - 1].included;
  if (included) {
    out.push(line);
  } else {
    strippedAny = true;
  }
}

if (stack.length > 0) {
  const top = stack[stack.length - 1];
  console.error(`strip_host_blocks: unclosed <!-- host:... --> opened at ${filePath}:${top.lineNum}`);
  process.exit(1);
}

let result = out.join("\n") + (hasTrailingNl && out.length > 0 ? "\n" : "");
if (hadHostFence && strippedAny) {
  result = result.replace(/\n{3,}/g, "\n\n");
}
process.stdout.write(result);
' "$host_tag" "$file"
}

[[ -d "$CLAUDE_SKILLS" ]] || die "Source not found: $CLAUDE_SKILLS"
[[ -d "$CLAUDE_COMMANDS" ]] || die "Source not found: $CLAUDE_COMMANDS"

# Root helpers are the maintained runtime. Skill-local copies are generated
# package resources so standalone installs never depend on a source checkout.
sync_runtime_helpers() {
  local dst helper
  local destinations=()
  if [[ $DO_CLAUDE -eq 1 ]]; then
    destinations+=("$CLAUDE_SKILLS" "$REPO_ROOT/claude-plugin/skills/autoresearch")
  fi
  if [[ $DO_OPENCODE -eq 1 ]]; then
    destinations+=("$REPO_ROOT/.opencode/skills/autoresearch")
  fi
  if [[ $DO_CODEX -eq 1 ]]; then
    destinations+=("$REPO_ROOT/.agents/skills/autoresearch" "$REPO_ROOT/plugins/autoresearch/skills/autoresearch")
  fi
  if [[ $DO_PI -eq 1 ]]; then
    destinations+=("$REPO_ROOT/pi-extension/skills/autoresearch")
  fi
  if [[ $DO_MUSE -eq 1 ]]; then
    destinations+=("$REPO_ROOT/.muse/skills/autoresearch")
  fi
  if [[ $DO_ANTIGRAVITY -eq 1 ]]; then
    destinations+=("$REPO_ROOT/antigravity-plugin/skills/autoresearch")
  fi
  if [[ $DO_DEVIN -eq 1 ]]; then
    destinations+=("$REPO_ROOT/devin-plugin/skills/autoresearch")
  fi
  if [[ $DO_DSH -eq 1 ]]; then
    destinations+=("$REPO_ROOT/dsh-plugin/skills/autoresearch")
  fi

  for dst in "${destinations[@]}"; do
    rm -rf "$dst/scripts"
    mkdir -p "$dst/scripts"
    for helper in orchestrate.sh score-regression.sh eval-tsv.mjs blind-judge.mjs fork-select.mjs learnings.mjs rsi-gate.mjs swarm-ctl.mjs assert-eval.mjs route-planner.mjs discover-ctl.mjs; do
      cp "$REPO_ROOT/scripts/$helper" "$dst/scripts/$helper"
      chmod +x "$dst/scripts/$helper"
    done
    if [[ -d "$REPO_ROOT/scripts/rsi-lib" ]]; then
      rm -rf "$dst/scripts/rsi-lib"
      cp -R "$REPO_ROOT/scripts/rsi-lib" "$dst/scripts/rsi-lib"
    fi
  done

  printf 'Runtime: synced canonical helpers to all skill distributions\n'
}

# Claude's checked-in plugin is generated from the canonical .claude surface too.
transform_claude() {
  local dst_skills="$REPO_ROOT/claude-plugin/skills/autoresearch"
  local dst_commands="$REPO_ROOT/claude-plugin/commands"

  rm -rf "$dst_skills" "$dst_commands/autoresearch" "$dst_commands/autoresearch.md"
  mkdir -p "$REPO_ROOT/claude-plugin/skills" "$dst_commands"
  cp -R "$CLAUDE_SKILLS" "$dst_skills"
  cp -R "$CLAUDE_COMMANDS/autoresearch" "$dst_commands/autoresearch"
  cp "$CLAUDE_COMMANDS/autoresearch.md" "$dst_commands/autoresearch.md"

  local f tmp
  while IFS= read -r -d '' f; do
    if grep -qE '<!--\s*(host:|/host\s*-->)' "$f"; then
      tmp="$(mktemp)"
      if ! strip_host_blocks claude "$f" > "$tmp"; then
        rm -f "$tmp"
        die "strip_host_blocks failed on $f"
      fi
      mv "$tmp" "$f"
    fi
  done < <(find "$dst_skills" "$dst_commands" -type f -name '*.md' -print0)

  printf 'Claude: transformed %s → %s\n' ".claude/" "claude-plugin/"
}

# --- OpenCode Transform ---
# Differences: colon → underscore in command names, AskUserQuestion → question,
# .claude/ → .opencode/, command files flattened with underscore naming

transform_opencode() {
  local dst_skills="$REPO_ROOT/.opencode/skills/autoresearch"
  local dst_commands="$REPO_ROOT/.opencode/commands"

  rm -rf "$dst_skills" "$dst_commands"/autoresearch*.md
  mkdir -p "$dst_skills/references" "$dst_commands"

  adapt_opencode() {
    strip_host_blocks none "$1" | sed \
      -e 's/`AskUserQuestion`/`question`/g' \
      -e 's/AskUserQuestion/question/g' \
      -e 's|/autoresearch:plan|/autoresearch_plan|g' \
      -e 's|/autoresearch:rsi|/autoresearch_rsi|g' \
      -e 's|/autoresearch:debug|/autoresearch_debug|g' \
      -e 's|/autoresearch:fix|/autoresearch_fix|g' \
      -e 's|/autoresearch:security|/autoresearch_security|g' \
      -e 's|/autoresearch:ship|/autoresearch_ship|g' \
      -e 's|/autoresearch:scenario|/autoresearch_scenario|g' \
      -e 's|/autoresearch:predict|/autoresearch_predict|g' \
      -e 's|/autoresearch:learn|/autoresearch_learn|g' \
      -e 's|/autoresearch:reason|/autoresearch_reason|g' \
      -e 's|/autoresearch:probe|/autoresearch_probe|g' \
      -e 's|/autoresearch:evals|/autoresearch_evals|g' \
      -e 's|/autoresearch:improve|/autoresearch_improve|g' \
      -e 's|/autoresearch:discover|/autoresearch_discover|g' \
      -e 's|/autoresearch:regression|/autoresearch_regression|g' \
      -e 's|name: autoresearch:plan|name: autoresearch_plan|g' \
      -e 's|name: autoresearch:rsi|name: autoresearch_rsi|g' \
      -e 's|name: autoresearch:debug|name: autoresearch_debug|g' \
      -e 's|name: autoresearch:fix|name: autoresearch_fix|g' \
      -e 's|name: autoresearch:security|name: autoresearch_security|g' \
      -e 's|name: autoresearch:ship|name: autoresearch_ship|g' \
      -e 's|name: autoresearch:scenario|name: autoresearch_scenario|g' \
      -e 's|name: autoresearch:predict|name: autoresearch_predict|g' \
      -e 's|name: autoresearch:learn|name: autoresearch_learn|g' \
      -e 's|name: autoresearch:reason|name: autoresearch_reason|g' \
      -e 's|name: autoresearch:probe|name: autoresearch_probe|g' \
      -e 's|name: autoresearch:evals|name: autoresearch_evals|g' \
      -e 's|name: autoresearch:improve|name: autoresearch_improve|g' \
      -e 's|name: autoresearch:discover|name: autoresearch_discover|g' \
      -e 's|\.\./\.\./commands/autoresearch/<name>\.md|../../commands/autoresearch_<name>.md|g' \
      -e 's|\.claude/skills/|.opencode/skills/|g' \
      -e 's|\.claude/commands/|.opencode/commands/|g'
  }

  # SKILL.md
  adapt_opencode "$CLAUDE_SKILLS/SKILL.md" > "$dst_skills/SKILL.md"

  # References (copy with adaptations)
  for ref in "$CLAUDE_SKILLS"/references/*.md; do
    [[ -f "$ref" ]] || continue
    adapt_opencode "$ref" > "$dst_skills/references/$(basename "$ref")"
  done

  # Core command (autoresearch.md)
  adapt_opencode "$CLAUDE_COMMANDS/autoresearch.md" > "$dst_commands/autoresearch.md"

  # Subcommand files (colon → underscore in filename)
  for cmd in "$CLAUDE_COMMANDS"/autoresearch/*.md; do
    [[ -f "$cmd" ]] || continue
    local base
    base="$(basename "$cmd")"
    adapt_opencode "$cmd" > "$dst_commands/autoresearch_${base}"
  done

  printf 'OpenCode: transformed %s → %s\n' ".claude/" ".opencode/"
}

# --- Codex Transform ---
# Differences: colon → space in invocations, /autoresearch:X → $autoresearch X,
# AskUserQuestion → request_user_input, merged into skills directory

transform_codex() {
  local dst_skills="$REPO_ROOT/plugins/autoresearch/skills/autoresearch"
  local dst_agents="$REPO_ROOT/.agents/skills/autoresearch"

  rm -rf "$dst_skills" "$dst_agents"
  mkdir -p "$dst_skills/references" "$dst_agents/references"

  adapt_codex() {
    strip_host_blocks codex "$1" | sed \
      -e 's|\.\./\.\./commands/autoresearch/<name>\.md|<name>.md|g' \
      -e 's|\.\./\.\./commands/autoresearch\.md|autoresearch.md|g' \
      -e 's/`AskUserQuestion`/`request_user_input`/g' \
      -e 's/AskUserQuestion/request_user_input/g' \
      -e 's|/autoresearch:plan|\$autoresearch plan|g' \
      -e 's|/autoresearch:rsi|\$autoresearch rsi|g' \
      -e 's|/autoresearch:debug|\$autoresearch debug|g' \
      -e 's|/autoresearch:fix|\$autoresearch fix|g' \
      -e 's|/autoresearch:security|\$autoresearch security|g' \
      -e 's|/autoresearch:ship|\$autoresearch ship|g' \
      -e 's|/autoresearch:scenario|\$autoresearch scenario|g' \
      -e 's|/autoresearch:predict|\$autoresearch predict|g' \
      -e 's|/autoresearch:learn|\$autoresearch learn|g' \
      -e 's|/autoresearch:reason|\$autoresearch reason|g' \
      -e 's|/autoresearch:probe|\$autoresearch probe|g' \
      -e 's|/autoresearch:evals|\$autoresearch evals|g' \
      -e 's|/autoresearch:improve|\$autoresearch improve|g' \
      -e 's|/autoresearch:discover|\$autoresearch discover|g' \
      -e 's|/autoresearch:regression|\$autoresearch regression|g' \
      -e 's|/autoresearch|\$autoresearch|g' \
      -e 's|\.claude/skills/|skills/autoresearch/|g' \
      -e 's|\.claude/commands/|skills/autoresearch/|g'
  }

  # Skills
  adapt_codex "$CLAUDE_SKILLS/SKILL.md" > "$dst_skills/SKILL.md"
  cp "$dst_skills/SKILL.md" "$dst_agents/SKILL.md"

  for ref in "$CLAUDE_SKILLS"/references/*.md; do
    [[ -f "$ref" ]] || continue
    local base
    base="$(basename "$ref")"
    adapt_codex "$ref" > "$dst_skills/references/$base"
    cp "$dst_skills/references/$base" "$dst_agents/references/$base"
  done

  # Command files (Codex merges commands into skills directory)
  adapt_codex "$CLAUDE_COMMANDS/autoresearch.md" > "$dst_skills/autoresearch.md"
  cp "$dst_skills/autoresearch.md" "$dst_agents/autoresearch.md"

  for cmd in "$CLAUDE_COMMANDS"/autoresearch/*.md; do
    [[ -f "$cmd" ]] || continue
    local cbase
    cbase="$(basename "$cmd")"
    adapt_codex "$cmd" > "$dst_skills/$cbase"
    cp "$dst_skills/$cbase" "$dst_agents/$cbase"
  done

  # Restore agents config
  mkdir -p "$dst_agents/agents"
  cat > "$dst_agents/agents/openai.yaml" <<'YAML'
interface:
  display_name: "Autoresearch"
  short_description: "Autonomous goal-directed iteration engine"
  brand_color: "#7C3AED"
  default_prompt: "Set a goal, define a metric, let Codex loop until done"

policy:
  allow_implicit_invocation: true
YAML

  printf 'Codex: transformed %s → plugins/ + .agents/\n' ".claude/"
}

# --- Muse Transform ---
# Differences: colon → space in invocations, /autoresearch:X → autoresearch X
# keyword form (Muse has no slash-command routing; the user addresses the
# skill by name with a subcommand keyword), AskUserQuestion → request_user_input,
# merged into the skills directory like the Codex surface. No hooks: Muse
# ships the core skill/runtime/install surface without hook parity.

transform_muse() {
  local dst_skills="$REPO_ROOT/.muse/skills/autoresearch"

  rm -rf "$dst_skills"
  mkdir -p "$dst_skills/references"

  adapt_muse() {
    strip_host_blocks none "$1" | sed \
      -e 's|\.\./\.\./commands/autoresearch/<name>\.md|<name>.md|g' \
      -e 's|\.\./\.\./commands/autoresearch\.md|autoresearch.md|g' \
      -e 's|\.claude/skills/autoresearch/|@@MUSE_SKILL@@/|g' \
      -e 's|\.claude/commands/autoresearch/|@@MUSE_SKILL@@/|g' \
      -e 's|\.claude/commands/|@@MUSE_SKILL@@/|g' \
      -e 's/`AskUserQuestion`/`request_user_input`/g' \
      -e 's/AskUserQuestion/request_user_input/g' \
      -e 's|/autoresearch:plan|autoresearch plan|g' \
      -e 's|/autoresearch:rsi|autoresearch rsi|g' \
      -e 's|/autoresearch:debug|autoresearch debug|g' \
      -e 's|/autoresearch:fix|autoresearch fix|g' \
      -e 's|/autoresearch:security|autoresearch security|g' \
      -e 's|/autoresearch:ship|autoresearch ship|g' \
      -e 's|/autoresearch:scenario|autoresearch scenario|g' \
      -e 's|/autoresearch:predict|autoresearch predict|g' \
      -e 's|/autoresearch:learn|autoresearch learn|g' \
      -e 's|/autoresearch:reason|autoresearch reason|g' \
      -e 's|/autoresearch:probe|autoresearch probe|g' \
      -e 's|/autoresearch:evals|autoresearch evals|g' \
      -e 's|/autoresearch:improve|autoresearch improve|g' \
      -e 's|/autoresearch:discover|autoresearch discover|g' \
      -e 's|/autoresearch:regression|autoresearch regression|g' \
      -e 's|/autoresearch|autoresearch|g' \
      -e 's|@@MUSE_SKILL@@|skills/autoresearch|g'
  }

  # Skills
  adapt_muse "$CLAUDE_SKILLS/SKILL.md" > "$dst_skills/SKILL.md"

  for ref in "$CLAUDE_SKILLS"/references/*.md; do
    [[ -f "$ref" ]] || continue
    local base
    base="$(basename "$ref")"
    adapt_muse "$ref" > "$dst_skills/references/$base"
  done

  # Command files (Muse merges commands into the skills directory)
  adapt_muse "$CLAUDE_COMMANDS/autoresearch.md" > "$dst_skills/autoresearch.md"

  for cmd in "$CLAUDE_COMMANDS"/autoresearch/*.md; do
    [[ -f "$cmd" ]] || continue
    local cbase
    cbase="$(basename "$cmd")"
    adapt_muse "$cmd" > "$dst_skills/$cbase"
  done

  printf 'Muse: transformed %s → .muse/\n' ".claude/"
}

# --- Claude Plugin Hooks Transform ---

transform_hooks() {
  local src_hooks="$REPO_ROOT/.claude/hooks/autoresearch"
  local dst_hooks="$REPO_ROOT/claude-plugin/hooks"

  [[ -d "$src_hooks" ]] || { printf 'Hooks: no source at %s, skipping\n' "$src_hooks"; return; }

  rm -rf "$dst_hooks"
  mkdir -p "$dst_hooks/lib"

  # Copy all hook files
  for f in "$src_hooks"/*.cjs "$src_hooks"/*.sh "$src_hooks"/*.json; do
    [[ -f "$f" ]] || continue
    cp "$f" "$dst_hooks/$(basename "$f")"
  done

  # Copy .ckignore baseline
  [[ -f "$src_hooks/.ckignore" ]] && cp "$src_hooks/.ckignore" "$dst_hooks/.ckignore"

  # Copy lib directory
  for f in "$src_hooks"/lib/*.cjs; do
    [[ -f "$f" ]] || continue
    cp "$f" "$dst_hooks/lib/$(basename "$f")"
  done

  # Ensure runner is executable
  [[ -f "$dst_hooks/node-hook-runner.sh" ]] && chmod +x "$dst_hooks/node-hook-runner.sh"

  printf 'Hooks: transformed %s → claude-plugin/hooks/\n' ".claude/hooks/autoresearch/"
}

# --- pi Transform ---
# Differences from canonical .claude/: colon → underscore in command names,
# /autoresearch:X → /autoresearch_X, AskUserQuestion → ctx.ui. The 14 commands
# become flat prompt templates under pi-extension/prompts/; the skill +
# references live under pi-extension/skills/autoresearch/.

transform_pi() {
  local dst_skills="$REPO_ROOT/pi-extension/skills/autoresearch"
  local dst_prompts="$REPO_ROOT/pi-extension/prompts"

  rm -rf "$dst_skills" "$dst_prompts"/autoresearch*.md
  mkdir -p "$dst_skills/references" "$dst_prompts"

  adapt_pi() {
    strip_host_blocks none "$1" | sed \
      -e 's/`AskUserQuestion`/`ctx.ui`/g' \
      -e 's/AskUserQuestion/ctx.ui/g' \
      -e 's|/autoresearch:plan|/autoresearch_plan|g' \
      -e 's|/autoresearch:rsi|/autoresearch_rsi|g' \
      -e 's|/autoresearch:debug|/autoresearch_debug|g' \
      -e 's|/autoresearch:fix|/autoresearch_fix|g' \
      -e 's|/autoresearch:security|/autoresearch_security|g' \
      -e 's|/autoresearch:ship|/autoresearch_ship|g' \
      -e 's|/autoresearch:scenario|/autoresearch_scenario|g' \
      -e 's|/autoresearch:predict|/autoresearch_predict|g' \
      -e 's|/autoresearch:learn|/autoresearch_learn|g' \
      -e 's|/autoresearch:reason|/autoresearch_reason|g' \
      -e 's|/autoresearch:probe|/autoresearch_probe|g' \
      -e 's|/autoresearch:evals|/autoresearch_evals|g' \
      -e 's|/autoresearch:improve|/autoresearch_improve|g' \
      -e 's|/autoresearch:discover|/autoresearch_discover|g' \
      -e 's|/autoresearch:regression|/autoresearch_regression|g' \
      -e 's|name: autoresearch:plan|name: autoresearch_plan|g' \
      -e 's|name: autoresearch:rsi|name: autoresearch_rsi|g' \
      -e 's|name: autoresearch:debug|name: autoresearch_debug|g' \
      -e 's|name: autoresearch:fix|name: autoresearch_fix|g' \
      -e 's|name: autoresearch:security|name: autoresearch_security|g' \
      -e 's|name: autoresearch:ship|name: autoresearch_ship|g' \
      -e 's|name: autoresearch:scenario|name: autoresearch_scenario|g' \
      -e 's|name: autoresearch:predict|name: autoresearch_predict|g' \
      -e 's|name: autoresearch:learn|name: autoresearch_learn|g' \
      -e 's|name: autoresearch:reason|name: autoresearch_reason|g' \
      -e 's|name: autoresearch:probe|name: autoresearch_probe|g' \
      -e 's|name: autoresearch:evals|name: autoresearch_evals|g' \
      -e 's|name: autoresearch:improve|name: autoresearch_improve|g' \
      -e 's|name: autoresearch:discover|name: autoresearch_discover|g' \
      -e 's|name: autoresearch:regression|name: autoresearch_regression|g' \
      -e 's|\.claude/skills/|pi-extension/skills/|g' \
      -e 's|\.claude/commands/|pi-extension/prompts/|g' \
      -e 's|\.\./\.\./commands/autoresearch/<name>\.md|../../prompts/autoresearch_<name>.md|g' \
      -e 's|\.\./\.\./commands/autoresearch\.md|../../prompts/autoresearch.md|g'
  }

  # SKILL.md + references
  adapt_pi "$CLAUDE_SKILLS/SKILL.md" > "$dst_skills/SKILL.md"
  for ref in "$CLAUDE_SKILLS"/references/*.md; do
    [[ -f "$ref" ]] || continue
    adapt_pi "$ref" > "$dst_skills/references/$(basename "$ref")"
  done

  # Core command → flat prompt template
  adapt_pi "$CLAUDE_COMMANDS/autoresearch.md" > "$dst_prompts/autoresearch.md"

  # Subcommand files (colon → underscore in filename)
  for cmd in "$CLAUDE_COMMANDS"/autoresearch/*.md; do
    [[ -f "$cmd" ]] || continue
    local base
    base="$(basename "$cmd")"
    adapt_pi "$cmd" > "$dst_prompts/autoresearch_${base}"
  done

  printf 'pi: transformed %s → %s\n' ".claude/" "pi-extension/"
}

# --- Antigravity Transform ---
# Differences from canonical .claude/: colon → space in invocations,
# /autoresearch:X → autoresearch X, AskUserQuestion → ask_question,
# subcommands merged into antigravity-plugin/skills/autoresearch/.
# Preserves antigravity-plugin/plugin.json, hooks.json, and hooks/.

transform_antigravity() {
  local dst_skills="$REPO_ROOT/antigravity-plugin/skills/autoresearch"

  rm -rf "$dst_skills"
  mkdir -p "$dst_skills/references"

  adapt_antigravity() {
    strip_host_blocks antigravity "$1" | sed \
      -e 's|\.\./\.\./commands/autoresearch/<name>\.md|<name>.md|g' \
      -e 's|\.\./\.\./commands/autoresearch\.md|autoresearch.md|g' \
      -e 's|\.claude/skills/autoresearch/|@@AGY_SKILL@@/|g' \
      -e 's|\.claude/commands/autoresearch/|@@AGY_SKILL@@/|g' \
      -e 's|\.claude/commands/|@@AGY_SKILL@@/|g' \
      -e 's/`AskUserQuestion`/`ask_question`/g' \
      -e 's/AskUserQuestion/ask_question/g' \
      -e 's/`WebSearch`/`search_web`/g' \
      -e 's/WebSearch/search_web/g' \
      -e 's|/autoresearch:plan|autoresearch plan|g' \
      -e 's|/autoresearch:rsi|autoresearch rsi|g' \
      -e 's|/autoresearch:debug|autoresearch debug|g' \
      -e 's|/autoresearch:fix|autoresearch fix|g' \
      -e 's|/autoresearch:security|autoresearch security|g' \
      -e 's|/autoresearch:ship|autoresearch ship|g' \
      -e 's|/autoresearch:scenario|autoresearch scenario|g' \
      -e 's|/autoresearch:predict|autoresearch predict|g' \
      -e 's|/autoresearch:learn|autoresearch learn|g' \
      -e 's|/autoresearch:reason|autoresearch reason|g' \
      -e 's|/autoresearch:probe|autoresearch probe|g' \
      -e 's|/autoresearch:evals|autoresearch evals|g' \
      -e 's|/autoresearch:improve|autoresearch improve|g' \
      -e 's|/autoresearch:discover|autoresearch discover|g' \
      -e 's|/autoresearch:regression|autoresearch regression|g' \
      -e 's|/autoresearch|autoresearch|g' \
      -e 's|@@AGY_SKILL@@|skills/autoresearch|g'
  }

  # SKILL.md + references
  adapt_antigravity "$CLAUDE_SKILLS/SKILL.md" > "$dst_skills/SKILL.md"
  for ref in "$CLAUDE_SKILLS"/references/*.md; do
    [[ -f "$ref" ]] || continue
    adapt_antigravity "$ref" > "$dst_skills/references/$(basename "$ref")"
  done

  # Core command + subcommands merged into skill folder
  adapt_antigravity "$CLAUDE_COMMANDS/autoresearch.md" > "$dst_skills/autoresearch.md"
  for cmd in "$CLAUDE_COMMANDS"/autoresearch/*.md; do
    [[ -f "$cmd" ]] || continue
    local cbase
    cbase="$(basename "$cmd")"
    adapt_antigravity "$cmd" > "$dst_skills/$cbase"
  done

  # Antigravity run_workflow templates
  local wf_src="$REPO_ROOT/scripts/antigravity-workflows"
  if [[ -d "$wf_src" ]]; then
    mkdir -p "$dst_skills/workflows"
    for wf in "$wf_src"/*.py; do
      [[ -f "$wf" ]] || continue
      cp "$wf" "$dst_skills/workflows/$(basename "$wf")"
    done
  fi

  printf 'Antigravity: transformed %s → %s\n' ".claude/" "antigravity-plugin/skills/autoresearch/"
}

# --- Devin Transform ---
# Differences from canonical .claude/: colon → space in invocations,
# /autoresearch:X → /autoresearch X, AskUserQuestion → ask_user_question,
# WebSearch → web_search, WebFetch → webfetch. Commands are merged into
# devin-plugin/skills/autoresearch/. Preserves .devin-plugin/, hooks.json,
# and hooks/.

transform_devin() {
  local dst_skills="$REPO_ROOT/devin-plugin/skills/autoresearch"

  rm -rf "$dst_skills"
  mkdir -p "$dst_skills/references"

  adapt_devin() {
    strip_host_blocks none "$1" | sed \
      -e 's|\.\./\.\./commands/autoresearch/<name>\.md|<name>.md|g' \
      -e 's|\.\./\.\./commands/autoresearch\.md|autoresearch.md|g' \
      -e 's|\.claude/skills/autoresearch/|@@DEVIN_SKILL@@/|g' \
      -e 's|\.claude/commands/autoresearch/|@@DEVIN_SKILL@@/|g' \
      -e 's|\.claude/commands/|@@DEVIN_SKILL@@/|g' \
      -e 's|`AskUserQuestion`|`ask_user_question`|g' \
      -e 's/AskUserQuestion/ask_user_question/g' \
      -e 's|`WebSearch`|`web_search`|g' \
      -e 's/WebSearch/web_search/g' \
      -e 's|`WebFetch`|`webfetch`|g' \
      -e 's/WebFetch/webfetch/g' \
      -e 's|/autoresearch:plan|/autoresearch plan|g' \
      -e 's|/autoresearch:rsi|/autoresearch rsi|g' \
      -e 's|/autoresearch:debug|/autoresearch debug|g' \
      -e 's|/autoresearch:fix|/autoresearch fix|g' \
      -e 's|/autoresearch:security|/autoresearch security|g' \
      -e 's|/autoresearch:ship|/autoresearch ship|g' \
      -e 's|/autoresearch:scenario|/autoresearch scenario|g' \
      -e 's|/autoresearch:predict|/autoresearch predict|g' \
      -e 's|/autoresearch:learn|/autoresearch learn|g' \
      -e 's|/autoresearch:reason|/autoresearch reason|g' \
      -e 's|/autoresearch:probe|/autoresearch probe|g' \
      -e 's|/autoresearch:evals|/autoresearch evals|g' \
      -e 's|/autoresearch:improve|/autoresearch improve|g' \
      -e 's|/autoresearch:discover|/autoresearch discover|g' \
      -e 's|/autoresearch:regression|/autoresearch regression|g' \
      -e 's|@@DEVIN_SKILL@@|skills/autoresearch|g'
  }

  # SKILL.md + references
  adapt_devin "$CLAUDE_SKILLS/SKILL.md" > "$dst_skills/SKILL.md"
  for ref in "$CLAUDE_SKILLS"/references/*.md; do
    [[ -f "$ref" ]] || continue
    adapt_devin "$ref" > "$dst_skills/references/$(basename "$ref")"
  done

  # Core command + subcommands merged into skill folder
  adapt_devin "$CLAUDE_COMMANDS/autoresearch.md" > "$dst_skills/autoresearch.md"
  for cmd in "$CLAUDE_COMMANDS"/autoresearch/*.md; do
    [[ -f "$cmd" ]] || continue
    adapt_devin "$cmd" > "$dst_skills/$(basename "$cmd")"
  done

  printf 'Devin: transformed %s → %s\n' ".claude/" "devin-plugin/skills/autoresearch/"
}

# --- DSH Transform ---
# Differences from canonical .claude/: colon → space in invocations,
# /autoresearch:X → autoresearch X, AskUserQuestion → ask_user,
# WebSearch → web_search, WebFetch → web_fetch. Commands are merged into
# dsh-plugin/skills/autoresearch/. Preserves dsh-plugin/package.json,
# dsh-plugin/cordis.patch.yml, and dsh-plugin/lib/.

transform_dsh() {
  local dst_skills="$REPO_ROOT/dsh-plugin/skills/autoresearch"

  rm -rf "$dst_skills"
  mkdir -p "$dst_skills/references"

  adapt_dsh() {
    strip_host_blocks dsh "$1" | sed \
      -e 's|\.\./\.\./commands/autoresearch/<name>\.md|<name>.md|g' \
      -e 's|\.\./\.\./commands/autoresearch\.md|autoresearch.md|g' \
      -e 's|\.claude/skills/autoresearch/|@@DSH_SKILL@@/|g' \
      -e 's|\.claude/commands/autoresearch/|@@DSH_SKILL@@/|g' \
      -e 's|\.claude/skills/|@@DSH_SKILL@@/|g' \
      -e 's|\.claude/commands/|@@DSH_SKILL@@/|g' \
      -e 's|`AskUserQuestion`|`ask_user`|g' \
      -e 's/AskUserQuestion/ask_user/g' \
      -e 's|`WebSearch`|`web_search`|g' \
      -e 's/WebSearch/web_search/g' \
      -e 's|`WebFetch`|`web_fetch`|g' \
      -e 's/WebFetch/web_fetch/g' \
      -e 's|/autoresearch:plan|autoresearch plan|g' \
      -e 's|/autoresearch:rsi|autoresearch rsi|g' \
      -e 's|/autoresearch:debug|autoresearch debug|g' \
      -e 's|/autoresearch:fix|autoresearch fix|g' \
      -e 's|/autoresearch:security|autoresearch security|g' \
      -e 's|/autoresearch:ship|autoresearch ship|g' \
      -e 's|/autoresearch:scenario|autoresearch scenario|g' \
      -e 's|/autoresearch:predict|autoresearch predict|g' \
      -e 's|/autoresearch:learn|autoresearch learn|g' \
      -e 's|/autoresearch:reason|autoresearch reason|g' \
      -e 's|/autoresearch:probe|autoresearch probe|g' \
      -e 's|/autoresearch:evals|autoresearch evals|g' \
      -e 's|/autoresearch:improve|autoresearch improve|g' \
      -e 's|/autoresearch:discover|autoresearch discover|g' \
      -e 's|/autoresearch:regression|autoresearch regression|g' \
      -e 's|/autoresearch|autoresearch|g' \
      -e 's|@@DSH_SKILL@@|skills/autoresearch|g'
  }

  # SKILL.md + references
  adapt_dsh "$CLAUDE_SKILLS/SKILL.md" > "$dst_skills/SKILL.md"
  for ref in "$CLAUDE_SKILLS"/references/*.md; do
    [[ -f "$ref" ]] || continue
    adapt_dsh "$ref" > "$dst_skills/references/$(basename "$ref")"
  done

  # Core command + subcommands merged into skill folder
  adapt_dsh "$CLAUDE_COMMANDS/autoresearch.md" > "$dst_skills/autoresearch.md"
  for cmd in "$CLAUDE_COMMANDS"/autoresearch/*.md; do
    [[ -f "$cmd" ]] || continue
    adapt_dsh "$cmd" > "$dst_skills/$(basename "$cmd")"
  done

  printf 'DSH: transformed %s → %s\n' ".claude/" "dsh-plugin/skills/autoresearch/"
}

# --- Main ---

if [[ $DO_CLAUDE -eq 1 ]]; then transform_claude; fi
if [[ $DO_OPENCODE -eq 1 ]]; then transform_opencode; fi
if [[ $DO_CODEX -eq 1 ]]; then transform_codex; fi
if [[ $DO_PI -eq 1 ]]; then transform_pi; fi
if [[ $DO_MUSE -eq 1 ]]; then transform_muse; fi
if [[ $DO_ANTIGRAVITY -eq 1 ]]; then transform_antigravity; fi
if [[ $DO_DEVIN -eq 1 ]]; then transform_devin; fi
if [[ $DO_DSH -eq 1 ]]; then transform_dsh; fi
sync_runtime_helpers
if [[ $DO_CLAUDE -eq 1 ]]; then transform_hooks; fi

printf 'Transform complete.\n'

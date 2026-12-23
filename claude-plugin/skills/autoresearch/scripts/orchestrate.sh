#!/usr/bin/env bash
# orchestrate.sh — deterministic seam for the autoresearch orchestrator loop.
#
#   classify   <goal-string>   → Goal archetype label (keyword heuristics)
#   next-hop   <state.json>    → Next subcommand from router decision table
#   units      <results.json>  → Units-remaining scalar (lower_is_better)
#   plateau    <state.json>    → Exit 0 if last N computed values are flat-or-worse
#   screen-cmd <shell-string>  → "ok" exit 0 | "refuse" exit 1 safety gate
#   verdict    <state.json>    → CONVERGED|FORK|PLATEAU|CEILING|BLOCKED + ship-gate
#
# All subcommands are pure and CI-usable via exit codes.
set -uo pipefail

# Fork-and-flush rounds a plateaued loop runs before verdict gives up. The
# fork-and-flush paper (arXiv:2610.07447) schedules two rounds per run, at 33%
# and 66% of the budget; a third rarely pays for its ~24% of budget.
FORK_ROUNDS_BEFORE_PLATEAU=2

# ---------------------------------------------------------------------------
# classify: map a goal string to one of the 10 Goal archetype labels.
# Priority order matters: higher-stakes archetypes checked first so that
# "fix and add the broken feature" → fix-broken, not build-feature.
# ---------------------------------------------------------------------------
classify() {
  local goal="${1:?usage: classify <goal-string>}"
  local g
  g=$(printf '%s' "$goal" | tr '[:upper:]' '[:lower:]')
  # Keywords match at a word start, so "prefix" is not "fix" and "address" is not "add".
  # Compounds that should still match (debug, hotfix, rebuild) are listed by name.

  # Explicit RSI module-improvement request — checked first so "用 RSI 优化/修复某模块"
  # routes to the RSI protocol rather than being swallowed by optimize-metric/fix-broken.
  if printf '%s' "$g" | grep -qE '(^|[^[:alnum:]_])rsi([^[:alnum:]_]|$)|(自我进化|递归改进|递归自改进|模块自迭代|模块提升闭环)'; then
    echo "rsi-improve"; return 0
  fi

  # Empirical boundary-breaking discovery for algorithms / quant / ML / systems
  if printf '%s' "$g" | grep -qE '(^|[^[:alnum:]_])discover([^[:alnum:]_]|$)|(挖掘缺陷|突破边界|实证挖掘|找突破)'; then
    echo "discover-system"; return 0
  fi

  # Security/hardening — above build because "secure" is higher stakes than "add"
  if printf '%s' "$g" | grep -qE '(^|[^[:alnum:]_])(security|secure|insecure|harden|vuln)|(安全|漏洞|审计|加固|渗透|鉴权)'; then
    echo "harden"; return 0
  fi

  # Broken/bugfix
  if printf '%s' "$g" | grep -qE '(^|[^[:alnum:]_])(fix|bug|broken|hotfix|bugfix)|^[[:space:]]*debug|(修复|报错|崩溃|异常|故障|排查|定位|修bug|修 bug)'; then
    echo "fix-broken"; return 0
  fi

  # debug anywhere else, with no build verb present, is still a bug hunt
  if printf '%s' "$g" | grep -qE '(^|[^[:alnum:]_])debug' \
    && ! printf '%s' "$g" | grep -qE '(^|[^[:alnum:]_])((re)?(build|implement)|add(s|ed|ing)?([^[:alnum:]_]|$))|(实现|新增|开发|搭建|增加功能|新功能)'; then
    echo "fix-broken"; return 0
  fi

  # Ship/release/deploy
  if printf '%s' "$g" | grep -qE '(^|[^[:alnum:]_])(re)?(ship|release|deploy)|(发布|上线|部署|发版|交付)'; then
    echo "ship-ready"; return 0
  fi

  # Open-ended system continuation / elevation after existing milestones
  if printf '%s' "$g" | grep -qE '(^|[^[:alnum:]_])(how.*(improve|evolve).*next|what.*improve.*next|where.*improve.*next|next milestone)|(怎么(继续|进一步)?提升|如何(继续|进一步)?提升|继续(提升|演进|迭代|升级)|还有(什么|哪些)?提升空间|下一步(怎么|如何|该怎么)(提升|做|走|演进))'; then
    echo "evolve-system"; return 0
  fi

  # Product direction — requires a "what …" question so bare "next"/"build" in a
  # build-feature goal (e.g. "build the next-gen parser") doesn't mis-route here.
  # Checked before optimize-metric so "产品优化" routes to what-to-build.
  if printf '%s' "$g" | grep -qE '(^|[^[:alnum:]_])(what.*build|what.*next)|(做什么|产品优化|产品改进|需求规划|路线图|竞品|用户痛点|写prd|出prd)'; then
    echo "what-to-build"; return 0
  fi

  # Build/implement/add — "feature" alone is insufficient; any of these words qualify
  if printf '%s' "$g" | grep -qE '(^|[^[:alnum:]_])((re)?(build|implement)|add(s|ed|ing)?([^[:alnum:]_]|$))|(实现|新增|开发|搭建|增加功能|新功能)'; then
    echo "build-feature"; return 0
  fi

  # Metric optimization
  if printf '%s' "$g" | grep -qE '(^|[^[:alnum:]_])(faster|smaller|reduce|optimize|coverage|benchmark)|(优化|提速|加速|降本|降延迟|性能|吞吐|覆盖率|算法|实验|调参|准确率|召回率|指标)'; then
    echo "optimize-metric"; return 0
  fi

  # Documentation
  if printf '%s' "$g" | grep -qE '(^|[^[:alnum:]_])(document|docs)|(文档|说明|wiki|总结代码|梳理架构)'; then
    echo "document"; return 0
  fi

  # Design decision — "should we" / "decide" / "approach"
  if printf '%s' "$g" | grep -qE '(^|[^[:alnum:]_])(should we|decide|approach)|(方案选型|技术选型|对比方案|架构决策|辩论|评估方案|该用哪个|怎么选)'; then
    echo "decide-design"; return 0
  fi

  # Default: open-ended investigation
  echo "explore"
}

# ---------------------------------------------------------------------------
# next-hop: cheap router over fields in a state JSON file.
# Decision order: errors → regression → untested gaps → independent verify → ship/DONE.
# ---------------------------------------------------------------------------
next-hop() {
  local state_file="${1:?usage: next-hop <state.json>}"
  if [[ ! -f "$state_file" ]]; then
    echo "ERROR: missing state file" >&2; return 2
  fi

  node - "$state_file" <<'NODE'
const fs = require('fs');
let state;
try {
  state = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
} catch {
  state = null;
}
const {
  errors_remaining: errors,
  regression_verdict: regression,
  untested_gaps: gaps,
  archetype = '',
  pending_verify: pendingVerify = false,
} = state ?? {};

if (!Number.isSafeInteger(errors) || errors < 0 || !Number.isSafeInteger(gaps) || gaps < 0
  || typeof regression !== 'string' || regression.length === 0 || typeof archetype !== 'string'
  || typeof pendingVerify !== 'boolean') {
  console.error('ERROR: malformed state file');
  process.exitCode = 2;
} else if (errors > 0) {
  console.log('fix');
} else if (regression === 'UNSTABLE') {
  console.log('regression');
} else if (gaps > 0) {
  console.log('debug');
} else if (pendingVerify) {
  console.log('verify');
} else {
  console.log(archetype === 'ship-ready' ? 'ship' : 'DONE');
}
NODE
}

# ---------------------------------------------------------------------------
# units: compute Units-remaining scalar from a results JSON file.
# Formula: failing_tests + open_hard_regressions + (metric_delta / metric_target)
# Prints "unknown" and exits 2 when inputs are missing or uncomputable.
# ---------------------------------------------------------------------------
units() {
  local results_file="${1:?usage: units <results.json>}"
  if [[ ! -f "$results_file" ]]; then
    echo "unknown"; return 2
  fi

  node - "$results_file" <<'NODE'
(() => {
  const fs = require('fs');
  const fail = () => {
    console.log('unknown');
    process.exitCode = 2;
  };

  let data;
  try {
    data = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  } catch {
    fail();
    return;
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    fail();
    return;
  }

  const {
    failing_tests: ft,
    open_hard_regressions: regressions,
    metric_delta: delta,
    metric_target: target,
  } = data;

  const isFiniteNum = (v) => typeof v === 'number' && Number.isFinite(v);
  if (!isFiniteNum(ft) || ft < 0 || !isFiniteNum(regressions) || regressions < 0
    || !isFiniteNum(delta) || !isFiniteNum(target) || target === 0) {
    fail();
    return;
  }

  const val = ft + regressions + (delta / target);
  if (!Number.isFinite(val)) {
    fail();
    return;
  }

  if (Number.isInteger(val)) {
    console.log(String(val));
  } else {
    console.log(String(Number(val.toPrecision(12))));
  }
})();
NODE
}

# ---------------------------------------------------------------------------
# plateau: read state.units_remaining; determine if progress has stalled.
# Skips interleaved "unknown" cycles; N=5 consecutive trailing unknowns = BLOCKED.
# Exit 0 = plateau (no net progress); exit 1 = still improving; exit 3 = BLOCKED.
# ---------------------------------------------------------------------------
plateau() {
  local state_file="${1:?usage: plateau <state.json>}"

  node - "$state_file" <<'NODE'
const fs = require('fs');
const n = 5;
const blocked = () => { console.log('BLOCKED'); process.exit(3); };
let history;
try {
  const state = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  history = state.units_remaining;
  if (!Array.isArray(history) || history.some(value =>
    value !== 'unknown' && (typeof value !== 'number' || !Number.isFinite(value) || value < 0))) {
    blocked();
  }
} catch {
  blocked();
}

let trailingUnknown = 0;
for (let i = history.length - 1; i >= 0 && history[i] === 'unknown'; i--) trailingUnknown++;
const values = history.filter(value => value !== 'unknown');
// An uncomputable runner is BLOCKED; unknown cycles never count as zero progress.
if (trailingUnknown >= n || values.length === 0) blocked();
if (values.length < n) process.exit(1);
// Lower is better. Oscillation with no net improvement is a plateau too.
process.exit(values[values.length - 1] < values[values.length - n] ? 1 : 0);
NODE
}

# ---------------------------------------------------------------------------
# screen-cmd: safety gate for shell strings before execution.
# Prints "ok" / "refuse". Database hosts other than localhost, 127.0.0.1 or a
# single-label name that starts with a letter need a _test or _ci dbname suffix.
# Bare substring "test" inside words like "latest" or "precision" must NOT qualify.
# ---------------------------------------------------------------------------
screen-cmd() {
  local cmd="${1:?usage: screen-cmd <shell-string>}"
  # A control byte (other than tab and newline) can confuse the readers below, and a
  # backslash before a newline joins two lines into one word (r\<newline>m is rm).
  # Both are refused as a whole kind.
  if printf '%s' "$cmd" | tr -d '\t\n' | LC_ALL=C grep -q '[[:cntrl:]]' \
    || [[ "$cmd" == *\\$'\n'* ]]; then
    echo "refuse"; return 1
  fi
  # The shell drops quotes and backslashes before it runs a name, so 'rm' and \rm are rm.
  local bare=${cmd//[\"\'\\]/}
  # $IFS and brace lists ({rm,-rf,/}) turn into spaces when bash runs them.
  bare=${bare//\$\{IFS\}/ }
  bare=${bare//\$IFS/ }
  bare=${bare//[\{\},]/ }

  # This check cannot expand variables, substitutions or brace lists, and each one can
  # build a name (${X}m, $X, r``m, `printf rm`, $'\x72m', r{m,}). So it refuses the whole
  # kind: any backtick, and any $ outside single quotes unless a closing double quote, a
  # space or the line end follows it (grep "ok$" is fine). A brace list outside quotes is
  # refused too. The scan below reads quotes the way bash does: a backslash escapes the
  # next character, and a single quote inside double quotes is just a character.
  # $"..." is a quoted string to bash, so it is marked like a backtick and refused.
  # Each quoted part is also kept (joined by \002) so a script passed to a nested shell
  # can be checked on its own.
  local scan live unquoted parts
  scan=$(printf '%s' "$cmd" | awk -v sq="'" -v dq='"' -v bs='\\' 'BEGIN { RS = "\001" } {
    q = ""; a = ""; b = ""; part = ""; parts = ""
    for (i = 1; i <= length($0); i++) {
      c = substr($0, i, 1)
      if (q == sq) { if (c == sq) { q = ""; a = a c; b = b c; parts = parts part "\002"; part = "" } else part = part c; continue }
      if (c == bs) { i++; a = a "_"; if (q == "") b = b "_"; else part = part c substr($0, i, 1); continue }
      if (q == dq) { a = a c; if (c == dq) { q = ""; b = b c; parts = parts part "\002"; part = "" } else part = part c; continue }
      if (c == "$" && substr($0, i + 1, 1) == dq) a = a "`"
      if (c == sq || c == dq) q = c
      a = a c; b = b c
    }
    printf "%s\001%s\001%s", a, b, parts part
  }')
  live=${scan%%$'\001'*}
  unquoted=${scan#*$'\001'}
  parts=${unquoted#*$'\001'}
  unquoted=${unquoted%%$'\001'*}
  if printf '%s' "$live" | grep -qE '`|\$[^"[:space:]]' \
    || printf '%s' "$unquoted" | grep -qE '\{[^[:space:]{}]*(,|\.\.)[^[:space:]{}]*\}'; then
    echo "refuse"; return 1
  fi

  # A glob in a command name (r?, /bin/r[m], sudo r*) can match any program, so a glob
  # in the first word of a command, after assignments, reserved words, flags and
  # numbers, is refused. After a launcher, every later word is checked, because an
  # option value (sudo -u root) can come before the name. Globs in arguments
  # (ls *.txt) and the test commands [ and [[ stay fine.
  # Every line is read, and a redirect target (>x, 2>/dev/null) is dropped first so it
  # cannot stand in for the command name.
  if printf '%s' "$unquoted" | awk '{
    line = $0; gsub(/[0-9]*[<>]+[&|]?[[:space:]]*[^[:space:];&|(){}<>]*/, " ", line)
    n = split(line, segs, /[;&|(){}<>]/)
    for (s = 1; s <= n; s++) {
      w = split(segs[s], words, /[[:space:]]+/)
      launched = 0
      for (k = 1; k <= w; k++) {
        x = words[k]
        if (x == "" || x ~ /^[A-Za-z_][A-Za-z0-9_]*=/ || x ~ /^-/ || x ~ /^[0-9]+$/) continue
        if (x ~ /^(if|then|else|elif|do|while|until|!)$/) continue
        y = x; sub(/^[^[:space:]]*[\/]/, "", y)
        if (y ~ /^(sudo|doas|env|exec|command|builtin|nohup|time|nice|ionice|timeout|xargs|stdbuf|chrt|taskset|eval)$/) { launched = 1; continue }
        if (x == "[" || x == "[[") break
        if (x ~ /[*?[]/) found = 1
        if (!launched) break
      }
    }
  }
  END { exit !found }'; then
    echo "refuse"; return 1
  fi

  # A shell or eval runs its quoted script as a new command, so each quoted part is
  # screened on its own too: bash -c 'X=rm; $X -rf /' and eval 'r? -rf /' are seen.
  # The outer shell drops the backslash in \$ and \`, so the inner script sees a live
  # expansion; those are refused outright when a nested shell is present.
  if printf '%s' "$bare" | grep -qE '(^|[[:space:];&|(){`<>])([^[:space:];&|(){`<>]*/)?(eval|sh|bash|zsh|dash|ksh|fish|source|su)([[:space:];&|()<>]|$)' \
    || printf '%s' "$bare" | grep -qE '(^|[;&|(){`])[[:space:]]*\.[[:space:]]'; then
    if [[ "$cmd" == *'\$'* || "$cmd" == *'\`'* ]]; then echo "refuse"; return 1; fi
    local part
    while IFS= read -r -d $'\002' part; do
      [[ -n "${part//[[:space:]]/}" ]] || continue
      screen-cmd "$part" >/dev/null || { echo "refuse"; return 1; }
    done <<< "$parts"$'\002'
  fi

  # env -S splits one argument into a new command line that the matchers cannot read.
  if printf '%s' "$bare" | grep -qE '(^|[[:space:];&|(){`<>])([^[:space:];&|(){`<>]*/)?env([[:space:]]+[^[:space:];&|()<>]+)*[[:space:]]+(-[a-zA-Z]*S|--split-string)'; then
    echo "refuse"; return 1
  fi

  # Each command matcher below starts at a space, ; & | ( ) { ` $ < or >, so `true;rm -rf /`
  # and `$(rm -rf ~)` are seen too. Flags are read from $bare, so rm "-rf" / is too.
  # rm with recursive AND force, in any flag arrangement: bundled (-rf/-Rf/-fr),
  # separate (-r -f), or long (--recursive --force). Both flags must be present.
  # The optional path prefix catches path-qualified invocations (/bin/rm, ./rm,
  # /usr/local/bin/rm) that a bare command-name anchor would miss.
  if printf '%s' "$bare" | grep -qE '(^|[[:space:];&|(){`\\$<>])([^[:space:];&|(){`<>]*/)?rm([[:space:];&|()<>]|$)'; then
    local rm_rec=0 rm_force=0
    printf '%s' "$bare" | grep -qE -- '(^|[[:space:]])-[a-zA-Z]*[rR]|(^|[[:space:]])--r(e(c(u(r(s(i(ve?)?)?)?)?)?)?)?([^[:alnum:]_-]|$)' && rm_rec=1
    printf '%s' "$bare" | grep -qE -- '(^|[[:space:]])-[a-zA-Z]*[fF]|(^|[[:space:]])--f(o(r(ce?)?)?)?([^[:alnum:]_-]|$)'     && rm_force=1
    if [[ "$rm_rec" -eq 1 && "$rm_force" -eq 1 ]]; then
      echo "refuse"; return 1
    fi
  fi

  # curl/wget piped to an interpreter (sh/bash/zsh/dash/fish/ksh/python/perl/ruby/
  # node/php), including a path-qualified one (| /bin/bash). Enumerated interpreters
  # rather than "refuse any curl pipe" so a legitimate derived predicate that pipes
  # curl output to a parser (jq/grep/awk) is not falsely refused.
  if printf '%s' "$bare" | grep -qE '(curl|wget)[^|]*\|[[:space:]]*([^[:space:]]*/)?(sh|bash|zsh|dash|fish|ksh|python[0-9.]*|perl|ruby|node|php)([[:space:];&|()<>]|$)'; then
    echo "refuse"; return 1
  fi

  # curl/wget piped through a launcher (sudo, env, exec, ...) into an interpreter.
  if printf '%s' "$bare" | grep -qE '(curl|wget)[^|]*\|[[:space:]]*(sudo|doas|env|exec|command|nohup|time)([[:space:]]+[^[:space:]|]+)*[[:space:]]+([^[:space:]]*/)?(sh|bash|zsh|dash|fish|ksh|python[0-9.]*|perl|ruby|node|php)([[:space:];&|()<>]|$)'; then
    echo "refuse"; return 1
  fi

  # A remote payload run without a pipe: bash <(curl ...), source <(curl ...),
  # bash -c "$(curl ...)", eval "$(curl ...)".
  if printf '%s' "$bare" | grep -qE '((sh|bash|zsh|dash|fish|ksh|python[0-9.]*|perl|ruby|node|php)|source|\.)[[:space:]]+(<[[:space:]]*)?<\([[:space:]]*(curl|wget)'; then
    echo "refuse"; return 1
  fi
  if printf '%s' "$bare" | grep -qE '((sh|bash|zsh|dash|fish|ksh|python[0-9.]*|perl|ruby|node|php)([[:space:]]+([^[:space:];&|]|[<>]&|&>)+)*[[:space:]]+-[a-zA-Z]*c[a-zA-Z]*|eval)[[:space:]]+["'"'"']?(\$\(|`)[[:space:]]*(curl|wget)'; then
    echo "refuse"; return 1
  fi

  # curl/wget routed through xargs into an interpreter. The xargs wrapper sidesteps the
  # direct pipe matcher above, so a remote payload still reaches a shell.
  if printf '%s' "$bare" | grep -qE '(curl|wget)[^|]*\|.*xargs.*[[:space:]]([^[:space:]]*/)?(sh|bash|zsh|dash|ksh|python[0-9.]*|perl|ruby|node|php)([[:space:];&|()<>]|$)'; then
    echo "refuse"; return 1
  fi

  # Output piped to netcat exfiltrates data off-host.
  if printf '%s' "$bare" | grep -qE '\|[[:space:]]*([^[:space:]]*/)?(nc|ncat|netcat)([[:space:];&|()<>]|$)'; then
    echo "refuse"; return 1
  fi

  # Raw block-device write — dd target or shell redirect onto a disk device wipes it.
  # Scoped to real device families (incl. SD/eMMC mmcblk, mdadm md, device-mapper dm-)
  # so dd/redirect to /dev/null or a regular file stays ok.
  if printf '%s' "$bare" | grep -qE '(of=|>[[:space:]]*)/dev/(sd|hd|vd|nvme|disk|mapper|loop|xvd|mmcblk|md|dm-)'; then
    echo "refuse"; return 1
  fi

  # Filesystem format destroys everything on a partition. Optional path prefix catches a
  # path-qualified invocation (/sbin/mkfs.ext4) that a bare-name anchor would miss.
  if printf '%s' "$bare" | grep -qE '(^|[[:space:];&|(){`\\$<>])([^[:space:];&|(){`<>]*/)?(mkfs|mke2fs)'; then
    echo "refuse"; return 1
  fi

  # find ... -delete mass-removes matched files. Both tokens required so a plain find
  # search (no -delete) is not refused; optional path prefix catches /usr/bin/find.
  if printf '%s' "$bare" | grep -qE '(^|[[:space:];&|(){`\\$<>])([^[:space:];&|(){`<>]*/)?find([[:space:];&|()<>]|$)' \
     && printf '%s' "$bare" | grep -qE '[[:space:]]-delete([[:space:];&|()<>]|$)'; then
    echo "refuse"; return 1
  fi

  # shred overwrites then unlinks — irrecoverable.
  if printf '%s' "$bare" | grep -qE '(^|[[:space:];&|(){`\\$<>])([^[:space:];&|(){`<>]*/)?shred([[:space:];&|()<>]|$)'; then
    echo "refuse"; return 1
  fi

  # truncate to zero size destroys file contents in place. Non-zero sizes are allowed.
  # Optional path prefix catches /usr/bin/truncate; size matcher covers -s 0, -s0,
  # --size 0, and --size=0.
  if printf '%s' "$bare" | grep -qE '(^|[[:space:];&|(){`\\$<>])([^[:space:];&|(){`<>]*/)?truncate([[:space:];&|()<>]|$)' \
     && printf '%s' "$bare" | grep -qE '(-s[[:space:]]*0|--size[[:space:]]*=?[[:space:]]*0)([[:space:];&|()<>]|$)'; then
    echo "refuse"; return 1
  fi

  # Recursive chmod to a zero mode locks an entire tree out of access. Scoped to the
  # zero lock-out (000/00/0 octal short forms) so ordinary recursive permission changes
  # are not refused; optional path prefix catches /bin/chmod.
  if printf '%s' "$bare" | grep -qE '(^|[[:space:];&|(){`\\$<>])([^[:space:];&|(){`<>]*/)?chmod([[:space:];&|()<>]|$)' \
     && printf '%s' "$bare" | grep -qE '(-R|--recursive)([[:space:];&|()<>]|$)' \
     && printf '%s' "$bare" | grep -qE '(^|[[:space:]])(000|00|0)([[:space:];&|()<>]|$)'; then
    echo "refuse"; return 1
  fi

  # Fork bomb pattern
  if printf '%s' "$cmd" | grep -qF ':(){ :|:'; then
    echo "refuse"; return 1
  fi
  if printf '%s' "$cmd" | grep -qE ':\(\)\{'; then
    echo "refuse"; return 1
  fi

  # AWS credential patterns (key IDs start with AKIA, secret keys are 40-char base64)
  if printf '%s' "$cmd" | grep -qE 'AKIA[0-9A-Z]{16}'; then
    echo "refuse"; return 1
  fi

  # PASSWORD= credential pattern
  if printf '%s' "$cmd" | grep -qE 'PASSWORD[[:space:]]*='; then
    echo "refuse"; return 1
  fi

  # Private key headers — pattern starts with dashes so pass -- to avoid flag misparse
  if printf '%s' "$cmd" | grep -qE -- 'BEGIN (RSA |EC |OPENSSH |DSA )?PRIVATE KEY'; then
    echo "refuse"; return 1
  fi

  # Database URL safety: extract host and dbname from postgres:// or postgresql:// URIs
  # Pattern: postgres(ql)://user:pass@HOST/DBNAME or postgres(ql)://HOST/DBNAME
  # A quote or backslash inside the scheme ('postgres'ql://) still gives the shell a URL,
  # so every URL the shell sees must also appear as plain text here.
  local seen_urls plain_urls
  seen_urls=$(printf '%s' "$bare" | grep -oE 'postgres(ql)?://' | wc -l)
  plain_urls=$(printf '%s' "$cmd" | grep -oE 'postgres(ql)?://' | wc -l)
  if [[ "$seen_urls" -ne "$plain_urls" ]]; then
    echo "refuse"; return 1
  fi
  if printf '%s' "$cmd" | grep -qE 'postgres(ql)?://'; then
    # Check every URL: one safe URL must not vouch for a second, real one.
    # A URL ends at whitespace, quotes or shell punctuation, so `A=url1;B=url2` is two URLs.
    # Each URL is read twice: cut at the first punctuation, and with the user:pass part kept
    # whole. `p&ss@prod` and `prod;x@localhost` each fail one of the two readings.
    # Known limit: a dotted user name with & in the password is refused too; run it by hand.
    # Refuse what this check cannot read safely: encoded text (%), several hosts (,),
    # a backslash (the shell drops it, so ho\st= is host=), and query keys that move
    # the connection (host, hostaddr, dbname, service).
    if printf '%s' "$cmd" | grep -qE 'postgres(ql)?://[^[:space:];|<>()]*[%,#\\]' \
      || printf '%s' "$cmd" | grep -qiE 'postgres(ql)?://[^[:space:];|<>()]*[?&](host|hostaddr|dbname|service)='; then
      echo "refuse"; return 1
    fi
    # A URL with nothing after the scheme leaves the host to PGHOST or -h, and a quoted
    # URL with a space in it (a password such as "p ss") is cut before its real host.
    if printf '%s' "$cmd" | grep -qE 'postgres(ql)?://([[:space:];&|<>()"'"'"'`]|$)' \
      || printf '%s' "$cmd" | grep -qE '["'"'"']postgres(ql)?://[^"'"'"']*[[:space:]]'; then
      echo "refuse"; return 1
    fi
    # A quote inside the URL (not just around it) hides where the host really ends.
    if printf '%s' "$cmd" | grep -qE 'postgres(ql)?://[^[:space:];&|<>()]*["'"'"'`][^[:space:];&|<>()"'"'"'`]'; then
      echo "refuse"; return 1
    fi
    local url rest authority db_path db_host db_name host_ok
    while IFS= read -r url; do
      # Split scheme://[user@]host[:port][/dbname][?query]; the query never feeds dbname.
      rest=${url#*://}
      authority=${rest%%/*}
      # Two @ signs leave it unclear which part is the host.
      if [[ "$authority" == *@*@* ]]; then echo "refuse"; return 1; fi
      # Some URL parsers end the host part at ? or #, so prod?@localhost may mean prod.
      if [[ "$authority" == *[?#]*@* ]]; then echo "refuse"; return 1; fi
      db_host=${authority##*@}
      # A ? after the host starts the query, so any later / is not a dbname path.
      if [[ "$db_host" == *\?* ]]; then db_path=""; else db_path=${rest:${#authority}}; fi
      db_host=${db_host%%[:?]*}
      db_path=${db_path%%\?*}
      db_name=${db_path#/}
      # Shell expansion in the name ($_test is an empty variable) hides the real name.
      if [[ "$db_name" == *[\$\{\}\*\[~]* ]]; then echo "refuse"; return 1; fi

      # Allowed hosts: localhost, 127.0.0.1, or a plain single-label name that starts
      # with a letter, such as a container (excluding prod/live/primary/master names).
      # Anything else is remote: IPv6, a number (2130706433 and 0x7f000001 are IPv4
      # addresses), and an empty host, which psql fills from PGHOST or -h.
      host_ok=0
      if [[ "$db_host" == "localhost" || "$db_host" == "127.0.0.1" ]]; then
        host_ok=1
      elif [[ "$db_host" =~ ^[A-Za-z][A-Za-z0-9_-]*$ ]]; then
        if ! printf '%s' "$db_host" | grep -qiE '(^|[-_])(prod|production|live|primary|master)([-_]|$)'; then
          host_ok=1
        fi
      fi

      # Non-allowlisted host: dbname must end with _test or _ci (anchored suffix, not substring)
      if [[ "$host_ok" -eq 0 ]] && ! printf '%s' "$db_name" | grep -qE '_test$|_ci$'; then
        echo "refuse"; return 1
      fi
    done < <(printf '%s' "$cmd" | grep -oE 'postgres(ql)?://[^[:space:];&|<>()"'"'"'`]+'
             printf '%s' "$cmd" | grep -oE 'postgres(ql)?://([^[:space:]/@]*@)?[^[:space:];&|<>()"'"'"'`]+')
  fi

  echo "ok"; return 0
}

# ---------------------------------------------------------------------------
# verdict: synthesize a convergence verdict from state JSON.
# Reads: units, plateau, ceiling, fork_rounds_since_progress, pending_verify. Prints
# verdict + ship-gate line. A plateau answers FORK (run a fork-and-flush round)
# until FORK_ROUNDS_BEFORE_PLATEAU rounds have run since the last progress,
# then PLATEAU. A reached ceiling is checked first and always answers CEILING.
# Pending independent verification prevents a converged verdict.
# Exit 0 = CONVERGED; exit 1 = not converged; exit 2 = error.
# ---------------------------------------------------------------------------
verdict() {
  local state_file="${1:?usage: verdict <state.json>}"
  node - "$state_file" "$FORK_ROUNDS_BEFORE_PLATEAU" <<'NODE'
const fs = require('fs');
const [stateFile, maxForkRounds] = process.argv.slice(2);
const report = (status, code) => {
  console.log(status);
  console.log(code === 0 ? 'ship=yes' : 'ship=no');
  process.exitCode = code;
};

let state;
try {
  state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
} catch {
  state = null;
}
const {
  units,
  plateau = false,
  ceiling = false,
  fork_rounds_since_progress: forkRounds = 0,
  pending_verify: pendingVerify = false,
} = state ?? {};
const rounds = typeof forkRounds === 'string' && /^\d+$/.test(forkRounds)
  ? Number(forkRounds)
  : forkRounds;

if (!Number.isFinite(units) || units < 0 || typeof plateau !== 'boolean' || typeof ceiling !== 'boolean'
  || !Number.isSafeInteger(rounds) || rounds < 0 || typeof pendingVerify !== 'boolean') {
  report('BLOCKED', 2);
} else if (ceiling) {
  report('CEILING', 1);
} else if (plateau) {
  report(rounds < Number(maxForkRounds) ? 'FORK' : 'PLATEAU', 1);
} else if (units === 0 && !pendingVerify) {
  report('CONVERGED', 0);
} else {
  report('BLOCKED', 1);
}
NODE
}

# ---------------------------------------------------------------------------
# validate-state: schema gate for orchestrator-state.json. The ledger is the
# loop's evidence trail; a malformed one must not be trusted to route from.
# Prints "valid" exit 0 | "invalid" exit 2. Node is a checked installation
# prerequisite, so use its JSON parser rather than approximating JSON with grep.
# ---------------------------------------------------------------------------
validate-state() {
  local state_file="${1:?usage: validate-state <state.json>}"
  if [[ ! -f "$state_file" ]]; then
    echo "invalid"; return 2
  fi

  if ! node -e '
    const fs = require("fs");
    const state = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const strings = ["goal", "archetype", "predicate", "terminal_choice"];
    if (!strings.every((key) => typeof state[key] === "string" && state[key].length > 0)) process.exit(1);
    if (!Number.isInteger(state.cycle) || state.cycle < 0) process.exit(1);
    if (!Array.isArray(state.units_remaining) || !Array.isArray(state.pipeline_log)) process.exit(1);
    if (state.pending_verify !== undefined && typeof state.pending_verify !== "boolean") process.exit(1);
    if (state.errors_remaining !== undefined && (!Number.isSafeInteger(state.errors_remaining) || state.errors_remaining < 0)) process.exit(1);
    if (state.untested_gaps !== undefined && (!Number.isSafeInteger(state.untested_gaps) || state.untested_gaps < 0)) process.exit(1);
    if (state.regression_verdict !== undefined && (typeof state.regression_verdict !== "string" || state.regression_verdict.length === 0)) process.exit(1);
  ' "$state_file" 2>/dev/null; then
    echo "invalid"; return 2
  fi

  echo "valid"; return 0
}

# ---------------------------------------------------------------------------
# screen-state-predicate: extract the pinned predicate from a persisted state
# file and re-run it through screen-cmd. Persisted commands are never trusted —
# a poisoned state file must not re-enter the loop with an unscreened command.
# Delegates the verdict (ok/refuse + exit) to screen-cmd; "invalid" exit 2 when
# the state has no pinned predicate.
# ---------------------------------------------------------------------------
screen-state-predicate() {
  local state_file="${1:?usage: screen-state-predicate <state.json>}"
  if [[ ! -f "$state_file" ]]; then
    echo "invalid"; return 2
  fi

  local pred
  if ! pred=$(node -e '
    const fs = require("fs");
    const state = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    if (typeof state.predicate !== "string" || state.predicate.length === 0 || state.predicate.includes("\0")) process.exit(1);
    process.stdout.write(state.predicate);
  ' "$state_file" 2>/dev/null); then
    echo "invalid"; return 2
  fi

  screen-cmd "$pred"
}

# ---------------------------------------------------------------------------
# triage: read-only goal + workspace snapshot for autonomous orchestrator triage.
# Usage: orchestrate.sh triage <goal-string> [repo_root] [--pretty]
# Never executes repo tests, builds, or eval scripts.
# ---------------------------------------------------------------------------
triage() {
  local goal="${1:?usage: triage <goal-string> [repo_root] [--pretty]}"
  shift
  local repo_root="."
  local pretty="0"
  for arg in "$@"; do
    if [[ "$arg" == "--pretty" ]]; then
      pretty="1"
    elif [[ "$repo_root" == "." ]]; then
      repo_root="$arg"
    fi
  done
  if [[ "${AR_PRETTY_JSON:-0}" == "1" ]]; then
    pretty="1"
  fi
  if [[ ! -d "$repo_root" ]]; then
    echo "ERROR: repo_root does not exist: $repo_root" >&2
    return 2
  fi

  local classify_hint
  classify_hint=$(classify "$goal")

  node - "$goal" "$repo_root" "$classify_hint" "$pretty" <<'NODE'
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const [goal, repoRootRaw, classifyHint, prettyFlag] = process.argv.slice(2);
const repoRoot = path.resolve(repoRootRaw);
const pretty = prettyFlag === '1';

const SKIP_DIRS = new Set([
  '.git', 'node_modules', '.venv', 'venv', '__pycache__',
  'dist', 'build', 'target', '.next', '.cache', 'coverage',
]);
const IGNORE_EXT_RE = /\.(lock|png|jpe?g|gif|svg|ico|webp|pdf|woff2?|ttf|eot|mp4|zip|tar|gz)$/i;
const LOCK_FILE_RE = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|poetry\.lock|Gemfile\.lock)$/i;

const scannedPaths = [];
const maxDepth = 3;
const maxEntries = 2000;

function walk(dir, depth) {
  if (depth > maxDepth || scannedPaths.length >= maxEntries) return;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (scannedPaths.length >= maxEntries) break;
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    const rel = path.relative(repoRoot, full).split(path.sep).join('/');
    if (rel === 'autoresearch' || rel.startsWith('autoresearch/')) continue;
    if (entry.isDirectory()) {
      walk(full, depth + 1);
    } else if (entry.isFile()) {
      scannedPaths.push(rel);
    }
  }
}

walk(repoRoot, 0);

// Git metadata (read-only, safe in non-git dirs)
let isGitRepo = false;
let currentBranch = null;
let onResearchBranch = false;
let dirtyCount = 0;
let recentCommits = [];
try {
  const inside = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
    cwd: repoRoot,
    timeout: 2000,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  if (inside === 'true') {
    isGitRepo = true;
    try {
      currentBranch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
        cwd: repoRoot,
        timeout: 2000,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim() || null;
      onResearchBranch = Boolean(currentBranch && /^(?:research|rsi)\//.test(currentBranch));
    } catch {
      currentBranch = null;
      onResearchBranch = false;
    }
    try {
      const st = execFileSync('git', ['status', '--porcelain'], {
        cwd: repoRoot,
        timeout: 2000,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      dirtyCount = st.split('\n').filter(Boolean).length;
    } catch {
      dirtyCount = 0;
    }
    try {
      const log = execFileSync('git', ['log', '-n', '5', '--pretty=format:%s'], {
        cwd: repoRoot,
        timeout: 2000,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      recentCommits = log.split('\n').map(s => s.trim()).filter(Boolean).slice(0, 5);
    } catch {
      recentCommits = [];
    }
  }
} catch {
  isGitRepo = false;
}

const g = String(goal || '');
const milestoneRe = /(roadmap|milestone|prd|design|arch|\bm[1-9]\b|m[1-9][-_]|phase[-_]?[0-9])/i;
const evalRe = /(eval|bench|backtest|metric|score|verify|strategy|factor|alpha|quant|train)/i;
const holdoutRe = /(holdout|oos|out[-_]?of[-]?sample|walk[-_]?forward|validation|val[-_]?split|confirm[-_]?split)/i;
const testFileRe = /(^|\/)(test|spec)s?(\/|$)|(\.|_)(test|spec)\.[a-z0-9]+$|^test_.*\.[a-z0-9]+$/i;
const quantDomainRe = /(quant|backtest|strategy|factor|alpha|sharpe|calmar|drawdown|portfolio|model|train|ranking|retrieval|benchmark|eval|prompt|量化|回测|策略|因子|夏普|卡玛|回撤|模型|算法|检索|排序)/i;
const productGoalRe = /(转化率|用户转化|付费转化|留存|复购|拉新|裂变|召回|定价|套餐|会员|付费墙|落地页|新手引导|引导流程|注册转化|结账|支付流程|增长|漏斗|产品方案|prd|icp|conversion|onboarding|pricing|checkout|funnel|retention|activation|signup|paywall|landing\s*page|growth|\bux\b)/i;

const hasReadme = scannedPaths.some(p => /^readme(\.[^/]+)?$/i.test(p));
const milestoneDocs = scannedPaths.filter(p => milestoneRe.test(p)).slice(0, 5);
const testFilesCount = scannedPaths.filter(p => testFileRe.test(p)).length;
const evalOrBacktestFiles = scannedPaths
  .filter(p => !IGNORE_EXT_RE.test(p) && !LOCK_FILE_RE.test(p) && evalRe.test(p))
  .slice(0, 5);
const hasHoldoutOrSplits = scannedPaths.some(p => holdoutRe.test(p));

// Prior autoresearch state (read-only)
const arDir = path.join(repoRoot, 'autoresearch');
let hasLearnings = false;
let hasPlaybook = false;
let simModules = [];
let recentRuns = [];
let latestHandoff = null;

if (fs.existsSync(arDir)) {
  hasLearnings = fs.existsSync(path.join(arDir, 'LEARNINGS.md'));
  hasPlaybook = fs.existsSync(path.join(arDir, 'playbook.md'));
  const simDir = path.join(arDir, 'sim');
  if (fs.existsSync(simDir)) {
    try {
      simModules = fs.readdirSync(simDir)
        .filter(f => f.endsWith('.json'))
        .sort()
        .map(f => f.replace(/\.json$/, ''));
    } catch {
      simModules = [];
    }
  }
  try {
    const runEntries = fs.readdirSync(arDir, { withFileTypes: true })
      .filter(d => d.isDirectory() && d.name !== 'sim')
      .map(d => {
        const full = path.join(arDir, d.name);
        let mtimeMs = 0;
        try { mtimeMs = fs.statSync(full).mtimeMs; } catch {}
        return { name: d.name, full, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
    recentRuns = runEntries.slice(0, 3).map(r => r.name);
    for (const r of runEntries) {
      const hp = path.join(r.full, 'handoff.json');
      if (fs.existsSync(hp)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(hp, 'utf8'));
          latestHandoff = {
            path: `autoresearch/${r.name}/handoff.json`,
            source: typeof parsed.source === 'string' ? parsed.source : null,
            status: typeof parsed.status === 'string' ? parsed.status : null,
          };
          break;
        } catch {
          // ignore malformed handoff
        }
      }
    }
  } catch {
    recentRuns = [];
  }
}

const goalHasQuantMl = quantDomainRe.test(g);
const goalIsProductGrowth = productGoalRe.test(g) && !goalHasQuantMl;
const repoHasQuantMl = scannedPaths.some(p => !IGNORE_EXT_RE.test(p) && !LOCK_FILE_RE.test(p) && quantDomainRe.test(p));

const goalSignals = {
  explicit_rsi: /(^|[^a-z0-9_])rsi([^a-z0-9_]|$)|(自我进化|递归改进|递归自改进|模块自迭代|模块提升闭环)/i.test(g),
  open_ended_elevation: classifyHint === 'evolve-system',
  discovery: classifyHint === 'what-to-build' || classifyHint === 'explore' || classifyHint === 'evolve-system'
    || /(挖掘需求|痛点|瓶颈|怎么提升|提升空间|discover|roadmap|prd|what.*next)/i.test(g),
  debate: classifyHint === 'decide-design' || /(辩论|方案选型|权衡|trade[- ]?off|debate|compare|which approach)/i.test(g),
  metric: classifyHint === 'optimize-metric' || /(metric|verify|benchmark|latency|throughput|accuracy|sharpe|drawdown|指标|准确率|夏普|回撤|耗时|优化)/i.test(g),
  fix: classifyHint === 'fix-broken' || /(fix|bug|error|crash|broken|fail|debug|修复|报错|异常|崩溃|故障)/i.test(g),
  security: classifyHint === 'harden' || /(security|vuln|audit|owasp|cve|harden|安全|漏洞|审计|鉴权)/i.test(g),
  ship: classifyHint === 'ship-ready' || /(ship|release|deploy|publish|发布|上线|部署)/i.test(g),
  product_growth_goal: goalIsProductGrowth,
  quant_or_ml_domain: goalHasQuantMl || (!goalIsProductGrowth && repoHasQuantMl),
};

const rsiReasons = [];
if (goalSignals.explicit_rsi) rsiReasons.push('explicit_rsi_goal');
if (classifyHint === 'discover-system' && goalSignals.quant_or_ml_domain) rsiReasons.push('empirical_discovery_quant_ml');
if (goalSignals.quant_or_ml_domain) rsiReasons.push('high_overfit_quant_ml_domain');
if (!goalIsProductGrowth && evalOrBacktestFiles.length > 0 && ['evolve-system', 'optimize-metric', 'rsi-improve', 'explore', 'what-to-build'].includes(classifyHint)) {
  rsiReasons.push('existing_eval_or_backtest_harness');
}
if (!goalIsProductGrowth && simModules.length > 0) rsiReasons.push('existing_sim_lineage');
if (!goalIsProductGrowth && classifyHint === 'evolve-system' && (milestoneDocs.length > 0 || testFilesCount > 0)) {
  rsiReasons.push('multi_stage_system_evolution');
}

const rsiRecommended = rsiReasons.length > 0;

let suggestedPipeline;
switch (classifyHint) {
  case 'rsi-improve':
    suggestedPipeline = ['rsi'];
    break;
  case 'discover-system':
    suggestedPipeline = rsiRecommended ? ['discover', 'reason', 'plan', 'rsi'] : ['discover', 'plan', 'classic'];
    break;
  case 'evolve-system':
    suggestedPipeline = rsiRecommended ? ['discover', 'reason', 'plan', 'rsi'] : (goalIsProductGrowth ? ['improve', 'reason'] : ['improve', 'reason', 'plan', 'classic']);
    break;
  case 'optimize-metric':
    suggestedPipeline = rsiRecommended ? ['plan', 'rsi'] : (goalIsProductGrowth ? ['improve', 'reason'] : ['plan', 'classic', 'evals']);
    break;
  case 'fix-broken':
    suggestedPipeline = ['debug', 'fix', 'regression'];
    break;
  case 'harden':
    suggestedPipeline = ['security', 'fix', 'security'];
    break;
  case 'ship-ready':
    suggestedPipeline = ['probe', 'debug', 'fix', 'regression', 'ship'];
    break;
  case 'build-feature':
    suggestedPipeline = ['plan', 'debug', 'fix', 'regression'];
    break;
  case 'what-to-build':
    suggestedPipeline = rsiRecommended ? ['discover', 'plan', 'rsi'] : (goalIsProductGrowth ? ['improve', 'reason'] : ['improve']);
    break;
  case 'decide-design':
    suggestedPipeline = ['reason'];
    break;
  case 'document':
    suggestedPipeline = ['learn'];
    break;
  default:
    suggestedPipeline = goalIsProductGrowth ? ['improve', 'reason'] : ['probe', 'scenario', 'plan'];
    break;
}

const out = {
  classify_hint: classifyHint,
  goal_signals: goalSignals,
  repo_signals: {
    is_git_repo: isGitRepo,
    current_branch: currentBranch,
    on_research_branch: onResearchBranch,
    dirty_count: dirtyCount,
    recent_commits: recentCommits,
    has_readme: hasReadme,
    milestone_docs: milestoneDocs,
    test_files_count: testFilesCount,
    eval_or_backtest_files: evalOrBacktestFiles,
    has_holdout_or_splits: hasHoldoutOrSplits,
    prior_autoresearch: {
      has_learnings: hasLearnings,
      has_playbook: hasPlaybook,
      sim_modules: simModules,
      recent_runs: recentRuns,
      latest_handoff: latestHandoff,
    },
  },
  discovery_mode: (!goalIsProductGrowth && (classifyHint === 'discover-system' || (rsiRecommended && evalOrBacktestFiles.length > 0))) ? 'discover' : 'improve',
  rsi_elevation: {
    recommended: rsiRecommended,
    reasons: rsiReasons,
  },
  suggested_pipeline: suggestedPipeline,
  note: 'advisory_hint_only: read key repo files and make the final multi-stage decision before user sign-off',
};

console.log(pretty ? JSON.stringify(out, null, 2) : JSON.stringify(out));
NODE
}

# ---------------------------------------------------------------------------
# closeout-check: read-only branch, dirty-worktree, holdout & LEARNINGS hygiene check.
# Usage: orchestrate.sh closeout-check [repo_root] [--run-dir <dir>] [--pretty]
# ---------------------------------------------------------------------------
closeout-check() {
  local repo_root="."
  local run_dir=""
  local pretty="0"
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --run-dir)
        run_dir="${2:-}"
        shift 2
        ;;
      --run-dir=*)
        run_dir="${1#--run-dir=}"
        shift
        ;;
      --pretty)
        pretty="1"
        shift
        ;;
      *)
        if [[ "$repo_root" == "." ]]; then
          repo_root="$1"
        fi
        shift
        ;;
    esac
  done
  if [[ "${AR_PRETTY_JSON:-0}" == "1" ]]; then
    pretty="1"
  fi
  if [[ ! -d "$repo_root" ]]; then
    echo "ERROR: repo_root does not exist: $repo_root" >&2
    return 2
  fi

  node - "$repo_root" "$run_dir" "$pretty" <<'NODE'
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const [repoRootRaw, runDirRaw, prettyFlag] = process.argv.slice(2);
const repoRoot = path.resolve(repoRootRaw);
const pretty = prettyFlag === '1';

let isGitRepo = false;
let currentBranch = null;
let onResearchBranch = false;
let dirtyTrackedCount = 0;
let dirtyNonAutoresearchCount = 0;
const currentDirtyTrackedNonAr = [];

try {
  const inside = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
    cwd: repoRoot,
    timeout: 2000,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  if (inside === 'true') {
    isGitRepo = true;
    try {
      currentBranch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
        cwd: repoRoot,
        timeout: 2000,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim() || null;
      onResearchBranch = Boolean(currentBranch && /^(?:research|rsi)\//.test(currentBranch));
    } catch {}
    try {
      const st = execFileSync('git', ['status', '--porcelain'], {
        cwd: repoRoot,
        timeout: 2000,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      for (const rawLine of st.split('\n')) {
        const line = rawLine.replace(/\r$/, '');
        if (!line) continue;
        const code = line.slice(0, 2);
        const filePart = line.slice(3).trim();
        let norm = filePart.includes(' -> ') ? filePart.split(' -> ').pop().trim() : filePart;
        if (norm.startsWith('"') && norm.endsWith('"') && norm.length >= 2) {
          norm = norm.slice(1, -1);
        }
        const isNonAr = norm !== 'autoresearch' && !norm.startsWith('autoresearch/');
        if (code !== '??') {
          dirtyTrackedCount += 1;
          if (isNonAr) currentDirtyTrackedNonAr.push(norm);
        }
        if (isNonAr) {
          dirtyNonAutoresearchCount += 1;
        }
      }
    } catch {}
  }
} catch {}

const learningsPath = path.join(repoRoot, 'autoresearch', 'LEARNINGS.md');
const hasLearnings = fs.existsSync(learningsPath);
const runDirSlug = runDirRaw ? path.basename(runDirRaw.replace(/\/+$/, '')) : null;
let learningsReferencedRun = null;
if (runDirSlug) {
  if (hasLearnings) {
    try {
      const text = fs.readFileSync(learningsPath, 'utf8');
      learningsReferencedRun = text.includes(runDirSlug);
    } catch {
      learningsReferencedRun = false;
    }
  } else {
    learningsReferencedRun = false;
  }
}

const degradedHoldouts = [];
const holdoutPath = path.join(repoRoot, 'autoresearch', 'holdout-ledger.json');
if (fs.existsSync(holdoutPath)) {
  try {
    const hl = JSON.parse(fs.readFileSync(holdoutPath, 'utf8'));
    for (const [hid, entry] of Object.entries((hl && hl.holdouts) || {})) {
      if (entry && (entry.degraded === true || Number(entry.opens_count || 0) >= 2)) {
        degradedHoldouts.push({ holdout_id: hid, opens_count: Number(entry.opens_count || 0) });
      }
    }
  } catch {}
}

const warnings = [];
if (onResearchBranch && dirtyNonAutoresearchCount > 0) {
  warnings.push(`on_research_branch_with_dirty_worktree: branch '${currentBranch}' has ${dirtyNonAutoresearchCount} uncommitted non-autoresearch file(s); return to main or commit/cherry-pick before continuing product work`);
} else if (onResearchBranch) {
  warnings.push(`on_research_branch: still checked out on '${currentBranch}'; switch back to main before starting a new phase or product work`);
}
if (degradedHoldouts.length > 0) {
  warnings.push(`degraded_holdouts_present: ${degradedHoldouts.map(h => `${h.holdout_id}(opens=${h.opens_count})`).join(', ')} — do NOT label these as single-shot sealed holdouts`);
}
if (runDirSlug && learningsReferencedRun === false) {
  warnings.push(`learnings_not_updated_for_run: '${runDirSlug}' not yet recorded in autoresearch/LEARNINGS.md`);
}
let unclosedContract = false;
let discoverControlPlaneBypassed = false;
let discoverStaticFullDevEcho = false;
let discoverPostHocReplaySuspect = false;
let discoverBlockedHandoffBypassed = false;
let discoverAuditEvidenceEmpty = false;
let preRunDirtyTrackedCount = null;
let runAddedDirtyTrackedCount = null;
if (runDirRaw) {
  const runDirAbs = path.isAbsolute(runDirRaw) ? runDirRaw : path.resolve(repoRoot, runDirRaw);
  const contractPath = path.join(runDirAbs, 'outcome-contract.json');
  if (fs.existsSync(contractPath)) {
    try {
      const c = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
      if (!c || typeof c !== 'object' || Array.isArray(c) || c.status !== 'closed') {
        unclosedContract = true;
        warnings.push(`unclosed_outcome_contract: '${runDirSlug || runDirRaw}/outcome-contract.json' is still open or corrupt — run close before exiting`);
      }
    } catch {
      unclosedContract = true;
      warnings.push(`unclosed_outcome_contract: '${runDirSlug || runDirRaw}/outcome-contract.json' is unreadable/corrupt — repair or close before exiting`);
    }
  }
  const discPath = path.join(runDirAbs, 'discovery-state.json');
  if (fs.existsSync(discPath)) {
    try {
      const d = JSON.parse(fs.readFileSync(discPath, 'utf8'));
      if (d && typeof d === 'object' && !Array.isArray(d)) {
        if (Array.isArray(d.pre_run_dirty_tracked) && d.pre_run_dirty_tracked_truncated !== true) {
          const preSet = new Set(d.pre_run_dirty_tracked);
          const addedDirtyTracked = Array.from(new Set(currentDirtyTrackedNonAr.filter((p) => !preSet.has(p)))).sort();
          preRunDirtyTrackedCount = Number(d.pre_run_dirty_tracked_count ?? d.pre_run_dirty_tracked.length);
          runAddedDirtyTrackedCount = addedDirtyTracked.length;
          if (runAddedDirtyTrackedCount > 0) {
            warnings.push(`discover_modified_tracked_files: '${runDirSlug || runDirRaw}' modified ${runAddedDirtyTrackedCount} tracked non-autoresearch file(s) during read-only discover (${addedDirtyTracked.slice(0, 5).join(', ')})`);
          }
        }
        if (String(d.status || '').toLowerCase() === 'closed' || d.closed_at) {
          if (d.mode === 'audit') {
            if (d.audit_evidence_empty === true || ((d.audit_checks || []).length === 0 && (d.verified_facts || []).length === 0 && d.close_reason !== 'ABORTED')) {
              discoverAuditEvidenceEmpty = true;
              warnings.push(`discover_audit_evidence_empty: '${runDirSlug || runDirRaw}' audit closed without audit_checks or verified_facts`);
            }
          } else {
            let ledgerRows = 0;
            const lp = path.join(runDirAbs, 'probe-ledger.tsv');
            if (fs.existsSync(lp)) {
              const lines = fs.readFileSync(lp, 'utf8').split(/\r?\n/).filter((ln) => ln.trim().length > 0);
              ledgerRows = Math.max(0, lines.length - 1);
            }
            if (d.control_plane_bypassed === true || (Number(d.probes_completed || 0) === 0 && ledgerRows >= 2)) {
              discoverControlPlaneBypassed = true;
              warnings.push(`discover_control_plane_bypassed: '${runDirSlug || runDirRaw}' recorded probes outside discover-ctl.mjs (probes_completed=0) — OE/QD multi-wave selection did not execute`);
            }
          }
          if (d.static_full_dev_echo === true) {
            discoverStaticFullDevEcho = true;
            warnings.push(`discover_static_full_dev_echo: '${runDirSlug || runDirRaw}' full_dev probe(s) echoed micro_screen verbatim`);
          }
          if (d.post_hoc_replay_suspect === true) {
            discoverPostHocReplaySuspect = true;
            warnings.push(`discover_post_hoc_replay_suspect: '${runDirSlug || runDirRaw}' echoed micro_screen in <2s with >=3 zero-surprise predictions — inspect for post-hoc JSON replay`);
          }
          if (d.last_handoff_check && (d.last_handoff_check.verdict === 'BLOCKED' || d.last_handoff_check.verdict === 'LIVE_PARITY_BLOCKED') && d.close_reason === 'COMPLETE') {
            discoverBlockedHandoffBypassed = true;
            warnings.push(`discover_blocked_handoff_bypassed: '${runDirSlug || runDirRaw}' closed as COMPLETE despite last handoff-check verdict ${d.last_handoff_check.verdict}`);
          }
        }
      }
    } catch {}
  }
}

const out = {
  ok: warnings.length === 0,
  is_git_repo: isGitRepo,
  current_branch: currentBranch,
  on_research_branch: onResearchBranch,
  dirty_tracked_count: dirtyTrackedCount,
  dirty_non_autoresearch_count: dirtyNonAutoresearchCount,
  ...(preRunDirtyTrackedCount !== null ? { pre_run_dirty_tracked_count: preRunDirtyTrackedCount, run_added_dirty_tracked_count: runAddedDirtyTrackedCount } : {}),
  has_learnings: hasLearnings,
  ...(runDirSlug ? { run_dir_slug: runDirSlug, learnings_referenced_run: learningsReferencedRun } : {}),
  ...(unclosedContract ? { unclosed_outcome_contract: true } : {}),
  ...(discoverControlPlaneBypassed ? { discover_control_plane_bypassed: true } : {}),
  ...(discoverStaticFullDevEcho ? { discover_static_full_dev_echo: true } : {}),
  ...(discoverPostHocReplaySuspect ? { discover_post_hoc_replay_suspect: true } : {}),
  ...(discoverBlockedHandoffBypassed ? { discover_blocked_handoff_bypassed: true } : {}),
  ...(discoverAuditEvidenceEmpty ? { discover_audit_evidence_empty: true } : {}),
  degraded_holdouts: degradedHoldouts,
  warnings,
};

console.log(pretty ? JSON.stringify(out, null, 2) : JSON.stringify(out));
NODE
}

case "${1:-}" in
  classify)               shift; classify               "$@" ;;
  triage)                 shift; triage                 "$@" ;;
  closeout-check)         shift; closeout-check         "$@" ;;
  next-hop)               shift; next-hop               "$@" ;;
  units)                  shift; units                  "$@" ;;
  plateau)                shift; plateau                "$@" ;;
  screen-cmd)             shift; screen-cmd             "$@" ;;
  verdict)                shift; verdict                "$@" ;;
  validate-state)         shift; validate-state         "$@" ;;
  screen-state-predicate) shift; screen-state-predicate "$@" ;;
  *) echo "usage: $0 {classify|triage|closeout-check|next-hop|units|plateau|screen-cmd|verdict|validate-state|screen-state-predicate}" >&2; exit 64 ;;
esac

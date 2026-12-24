---
description: Rebuild a failed GitHub Actions job locally and say whether it reproduced
argument-hint: "<run or job address> [--job name]"
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/bin/rewindci.mjs" *)
---

Rebuild this failed job from the current repository's clone.

!`node "${CLAUDE_PLUGIN_ROOT}/bin/rewindci.mjs" $ARGUMENTS --repo . ; true`

Report the verdict and its reasons in the tool's own words, then the list of differences from GitHub.
If it reproduced, find the cause in the code and propose a fix. If it did not, do not change code:
explain what the verdict means and what to check next.

// Compares what happened locally with what happened on GitHub and says, with reasons, whether the failure reproduced.

const SIGNAL = /error|fail|assert|exception|panic|not ok|✗|✖|×|expected|traceback|cannot|could not|unable|undefined|denied|refused|timed? ?out|no such|missing|invalid|unexpected|segmentation|killed/i;
const NOISE = /^(##\[(group|endgroup|command|debug|warning)\]|npm (warn|notice)|\s*$)/i;

export function clean(log) {
  return log.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r/g, "").split("\n").map((line) => line.replace(/^\uFEFF?\d{4}-\d{2}-\d{2}T[\d:.]+Z ?/, ""));
}

/** The part of a GitHub job log that belongs to the step that failed: from its "Run" group to the first error marker. */
export function failingSection(log) {
  const lines = clean(log);
  const error = lines.findIndex((line) => line.startsWith("##[error]"));
  if (error < 0) return lines.slice(-200);
  let start = error;
  while (start > 0 && !/^##\[group\]Run /.test(lines[start])) start--;
  return lines.slice(start, error + 1);
}

function normal(line) {
  return line.replace(/^##\[error\]/, "").toLowerCase()
    .replace(/\/home\/runner\/work\/[^/\s]+\/[^/\s]+\/?|\/github\/workspace\/?|\/__w\/[^/\s]+\/[^/\s]+\/?|\/tmp\/[\w.-]+\/(?:workspace\/)?/g, "")
    .replace(/\(?\b\d+(\.\d+)?\s?(ms|s|m)\b\)?/g, "").replace(/0x[0-9a-f]+|\b[0-9a-f]{7,40}\b/g, "#").replace(/\d+/g, "#").replace(/\s+/g, " ").trim();
}

/** The distinctive error lines of a log, normalised so that paths, timings and numbers don't matter. */
export function signature(lines) {
  const out = new Set();
  for (const line of Array.isArray(lines) ? lines : clean(lines)) {
    if (NOISE.test(line) || !SIGNAL.test(line)) continue;
    const key = normal(line);
    if (key.length >= 8 && !/^process completed with exit code #\.?$/.test(key)) out.add(key);
    if (out.size >= 60) break;
  }
  return out;
}

export const exitCode = (lines) => { const hit = lines.join("\n").match(/exit code (\d+)/i); return hit ? Number(hit[1]) : null; };

/**
 * @param {{failedStep: {number: number, name: string}|null, log: string|null}} ci what GitHub recorded
 * @param {{steps: object[], differences: string[]}} local what the local run did
 */
export function judge(ci, local) {
  const reasons = [], failed = local.steps.find((s) => s.outcome === "failed");
  const ran = local.steps.filter((s) => s.kind === "run" && s.outcome !== "not reached");
  const ciSection = ci.log ? failingSection(ci.log) : null;
  const ciSign = ciSection ? signature(ciSection) : new Set();
  // GitHub's step names are the surest link; numbers shift when GitHub adds its own steps
  const named = ci.failedStep ? local.steps.filter((s) => s.name === ci.failedStep.name) : [];
  const target = !ci.failedStep ? null : named.length === 1 ? named[0] : named.find((s) => s.number === ci.failedStep.number) ?? local.steps.find((s) => s.number === ci.failedStep.number) ?? null;
  const blockers = local.differences.filter((d) => /was not run|not started|was not installed|left empty/.test(d));
  let verdict, summary;

  if (!ci.failedStep) { verdict = "inconclusive"; summary = "GitHub's record names no failed step for this job, so there is nothing to compare the local run with."; }
  else if (target && target.kind !== "run") {
    verdict = "inconclusive";
    summary = `On GitHub the job failed in step ${ci.failedStep.number} (${ci.failedStep.name}), which is an action rewindci does not run. The failure can't be rebuilt locally.`;
  } else if (!failed) {
    if (target && target.outcome === "passed") {
      verdict = "not reproduced";
      summary = `Step ${target.number} (${target.name}) failed on GitHub and passed locally.`;
      reasons.push(blockers.length ? "The local run differs from GitHub's in ways that could hide the failure (listed below), so a pass here does not prove the code is fine." : "Nothing known was left out of the local run, which points to something that varies between runs: timing, ordering, network, or the runner's own software.");
    } else { verdict = "inconclusive"; summary = `The local run never reached step ${ci.failedStep.number} (${ci.failedStep.name}) in a state that could fail: ${target ? `it was ${target.outcome}` : "that step is not in the workflow file at this commit"}.`; }
  } else if (target && failed.number === target.number) {
    const localSign = signature(failed.output ?? "");
    const shared = [...ciSign].filter((line) => localSign.has(line));
    const ciExit = ciSection ? exitCode(ciSection) : null;
    if (!ci.log) { verdict = "reproduced"; summary = `The same step failed locally: step ${failed.number} (${failed.name}), exit code ${failed.exitCode}.`; reasons.push("GitHub's log for the job could not be fetched, so only the step and not the error text was compared."); }
    else if (ciSign.size === 0) { verdict = "reproduced"; summary = `The same step failed locally: step ${failed.number} (${failed.name}).`; reasons.push("GitHub's log has no distinctive error lines to compare, so the match is on the step" + (ciExit !== null ? ` and exit code (GitHub ${ciExit}, local ${failed.exitCode})` : "") + " only."); }
    else {
      const share = shared.length / ciSign.size;
      if (share >= 0.5) { verdict = "reproduced"; summary = `The same step failed locally with the same errors: step ${failed.number} (${failed.name}).`; }
      else if (shared.length) { verdict = "reproduced"; summary = `The same step failed locally, with some of the same errors: step ${failed.number} (${failed.name}).`; reasons.push("Less than half of GitHub's error lines appear locally, so check the two outputs side by side."); }
      else { verdict = "failed differently"; summary = `Step ${failed.number} (${failed.name}) failed locally too, but none of GitHub's error lines appear in the local output. This may be a different failure.`; }
      reasons.push(`${shared.length} of ${ciSign.size} distinctive error lines from GitHub's log appear in the local output.`);
      if (ciExit !== null) reasons.push(`Exit code: GitHub ${ciExit}, local ${failed.exitCode}.`);
    }
    if (verdict !== "failed differently") reasons.push(...sharedSample(shared));
  } else {
    verdict = "failed differently";
    const before = !target || failed.number < target.number;
    summary = `The local run failed at step ${failed.number} (${failed.name}), ${before ? "before reaching" : "not at"} step ${ci.failedStep.number} (${ci.failedStep.name}) where GitHub's failed.`;
    reasons.push(before ? "A step that passed on GitHub failed here, which usually means the local setup is missing something GitHub's runner has. Fix that first; this says nothing yet about the original failure." : "The failures are in different steps.");
  }
  if (ran.length === 0 && verdict !== "inconclusive") { verdict = "inconclusive"; summary = "No step of the job could be run locally."; }
  return { verdict, summary, reasons, differences: local.differences, ciErrorLines: [...ciSign].slice(0, 8), failedLocally: failed ? { number: failed.number, name: failed.name, exitCode: failed.exitCode } : null };
}

const sharedSample = (shared) => (shared.length ? [`Shared error line: ${shared[0]}`] : []);

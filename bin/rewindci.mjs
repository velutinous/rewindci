#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { failedStep, FetchError, fromFolder, load, pick, token as findToken } from "../lib/github.mjs";
import { execute, RunError } from "../lib/run.mjs";
import { judge } from "../lib/verdict.mjs";
import { plan, PlanError } from "../lib/workflow.mjs";
import { YamlError } from "../lib/yaml.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
const HELP = `rewindci ${version}: rebuild a failed GitHub Actions job on this machine and say whether it reproduced.

  rewindci <run or job address> [options]
  rewindci demo                      rebuild a made-up failed job that ships with rewindci

  --job <name>        which job, when more than one failed
  --repo <folder>     take the commit from this local clone instead of fetching it from GitHub
  --image <image>     container image to use instead of the one rewindci picks
  --runner host       run the steps straight on this machine instead of in a container (less faithful)
  --plan              show what would run, and stop
  --no-network        give the container no network
  --timeout <secs>    stop a step after this long (default 900)
  --keep              keep the working folder afterwards and print where it is
  --from <folder>     read the run's record from saved files instead of GitHub
  --json              print the result as JSON

GitHub access: set GITHUB_TOKEN, or sign in with the gh command. Public runs' metadata can be read
without one, but GitHub gives job logs only to signed-in callers.

Exit codes: 0 reproduced, 1 not reproduced, 3 failed differently, 4 inconclusive, 2 could not run.
`;
const CODES = { "reproduced": 0, "not reproduced": 1, "failed differently": 3, "inconclusive": 4 };

const args = process.argv.slice(2);
const options = { runner: "docker", timeout: 900 };
let target = null;
for (let i = 0; i < args.length; i++) {
  const arg = args[i], value = () => { if (args[i + 1] === undefined) fail(`${arg} needs a value.`); return args[++i]; };
  if (arg === "-h" || arg === "--help") { process.stdout.write(HELP); process.exit(0); }
  else if (arg === "--version") { console.log(version); process.exit(0); }
  else if (arg === "--job") options.job = value();
  else if (arg === "--repo") options.repo = value();
  else if (arg === "--image") options.image = value();
  else if (arg === "--runner") { options.runner = value(); if (!["docker", "host"].includes(options.runner)) fail("--runner is docker or host."); }
  else if (arg === "--from") options.from = value();
  else if (arg === "--timeout") { options.timeout = Number(value()); if (!(options.timeout > 0)) fail("--timeout needs a number of seconds."); }
  else if (arg === "--plan") options.plan = true;
  else if (arg === "--no-network") options.network = false;
  else if (arg === "--keep") options.keep = true;
  else if (arg === "--json") options.json = true;
  else if (arg.startsWith("-")) fail(`Unknown option ${arg}. Run rewindci --help.`);
  else target = arg;
}
function fail(message) { console.error(message); process.exit(2); }
const say = (text = "") => { if (!options.json) process.stdout.write(text + "\n"); };

let demoRepo = null;
try {
  if (target === "demo") {
    // the demo's "repository" is a folder of files; it becomes a real git repository so there is a commit to check out
    demoRepo = mkdtempSync(join(tmpdir(), "rewindci-demo-"));
    cpSync(join(root, "examples", "demo", "project"), demoRepo, { recursive: true });
    const git = (...a) => spawnSync("git", ["-C", demoRepo, "-c", "user.name=demo", "-c", "user.email=demo@example.com", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8" });
    git("init", "-q"); git("add", "-A"); git("commit", "-q", "-m", "demo");
    options.from = join(root, "examples", "demo"); options.repo = demoRepo; options.demoSha = git("rev-parse", "HEAD").stdout.trim();
    if (!args.includes("--runner")) options.runner = spawnSync("docker", ["version", "--format", "{{.Server.Version}}"]).status === 0 ? "docker" : "host";
    say("This is a made-up run that ships with rewindci, not a real one from GitHub.\n");
  } else if (!target && !options.from) { process.stdout.write(HELP); process.exit(2); }

  const token = options.from ? null : findToken();
  const record = options.from ? fromFolder(options.from) : await load(target, { token, job: options.job });
  if (options.demoSha) record.run.head_sha = options.demoSha;
  const job = pick(record, options.job);
  if (!job) fail("This run has no jobs.");
  const ciStep = failedStep(job);
  const thePlan = plan(record.workflow, { jobName: job.name, image: options.image, github: { sha: record.run.head_sha, repository: `${record.owner}/${record.repo}`, ref_name: record.run.head_branch, event_name: record.run.event, run_id: record.runId } });

  say(`Job: ${job.name}  (${record.owner}/${record.repo}, commit ${record.run.head_sha.slice(0, 7)}, ${record.run.path})`);
  say(`On GitHub: ${job.conclusion}${ciStep ? ` at step ${ciStep.number}, ${ciStep.name}` : ""}`);
  say(`Locally: ${options.runner === "docker" ? `container from ${thePlan.image} (${thePlan.imageWhy})` : "straight on this machine, no container"}`);
  if (options.plan) {
    say("\nSteps:");
    for (const step of thePlan.steps) say(`  ${step.number}. ${step.name}  [${step.kind === "run" ? "will run" : step.kind === "checkout" ? "rewindci checks out the commit" : step.kind === "toolchain" ? (options.runner === "host" ? "left out: this machine's own version is used" : step.note) : step.harmless ? "left out, harmless" : "left out"}]`);
    say("\nDifferences from GitHub:"); for (const d of options.runner === "host" ? ["the steps run straight on this machine, not in a container", ...thePlan.differences.filter((x) => !x.startsWith("the image is"))] : thePlan.differences) say(`  - ${d}`);
    if (options.json) process.stdout.write(JSON.stringify({ job: job.name, image: thePlan.image, steps: thePlan.steps.map(({ raw, ...s }) => s), differences: thePlan.differences }, null, 2) + "\n");
    process.exit(0);
  }
  say("");
  const stop = new AbortController();
  process.on("SIGINT", () => { stop.abort(); });
  const local = await execute(thePlan, { runner: options.runner, record, repoPath: options.repo, token, network: options.network, timeoutMs: options.timeout * 1000, keep: options.keep, signal: stop.signal,
    onEvent: (e) => { if (e.type === "step") say(`  ${String(e.number).padStart(2)}. ${e.outcome.padEnd(22)} ${e.name}${e.seconds ? `  (${e.seconds}s)` : ""}${e.note ? `  [${e.note}]` : ""}`); } });
  const result = judge({ failedStep: ciStep, log: record.log }, local);
  if (!record.log && record.logError) result.reasons.push(`GitHub's log could not be read: ${record.logError}`);

  if (options.json) process.stdout.write(JSON.stringify({ job: job.name, commit: record.run.head_sha, runner: options.runner, image: options.runner === "docker" ? thePlan.image : null, github: { conclusion: job.conclusion, failedStep: ciStep }, ...result, steps: local.steps, workspace: local.workspace }, null, 2) + "\n");
  else {
    const failed = local.steps.find((s) => s.outcome === "failed");
    if (failed?.output) {
      const lines = failed.output.trimEnd().split("\n");
      const first = lines.findIndex((line) => /\bnot ok\b|error|fail|✖|exception|traceback|panic/i.test(line));
      const from = first < 0 ? Math.max(0, lines.length - 15) : Math.max(0, first - 1);
      say(`\nStep ${failed.number} locally, ${first < 0 ? "last lines" : "from the first error"}:`);
      for (const line of lines.slice(from, from + 15)) say(`  | ${line}`);
      if (lines.length > from + 15) say(`  | … ${lines.length - from - 15} more lines`);
    }
    say(`\nVerdict: ${result.verdict.toUpperCase()}`);
    say(result.summary);
    for (const reason of result.reasons) say(`  - ${reason}`);
    say("\nHow the local run differed from GitHub's:"); for (const d of result.differences) say(`  - ${d}`);
    if (local.workspace) say(`\nWorking folder kept at ${local.workspace}`);
  }
  process.exitCode = CODES[result.verdict];
} catch (error) {
  if (error instanceof FetchError || error instanceof PlanError || error instanceof RunError || error instanceof YamlError) { console.error(error.message); process.exitCode = 2; }
  else throw error;
} finally { if (demoRepo) rmSync(demoRepo, { recursive: true, force: true }); }

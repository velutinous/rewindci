// Runs a plan's steps one after another, in a container or (less faithfully) straight on this machine.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { decide, prepare } from "./workflow.mjs";

export class RunError extends Error {}
const SHELLS = { bash: ["bash", "--noprofile", "--norc", "-eo", "pipefail"], sh: ["sh", "-e"], python: ["python"], pwsh: null };
const KEEP = 20000;   // characters of each step's output kept for the verdict and the report

function capture(command, args, { cwd, env, timeoutMs, onOutput, signal }) {
  return new Promise((done) => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "", timedOut = false;
    const take = (chunk) => { const text = chunk.toString(); onOutput?.(text); output += text; if (output.length > KEEP * 2) output = output.slice(0, KEEP / 2) + "\n… output shortened …\n" + output.slice(-KEEP); };
    child.stdout.on("data", take); child.stderr.on("data", take);
    const timer = timeoutMs ? setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs) : null;
    const stop = () => child.kill("SIGKILL");
    signal?.addEventListener("abort", stop, { once: true });
    child.on("error", (error) => { clearTimeout(timer); done({ exitCode: 127, output: output + String(error.message), timedOut }); });
    child.on("close", (code, killedBy) => { clearTimeout(timer); signal?.removeEventListener("abort", stop); done({ exitCode: code ?? (killedBy ? 137 : 1), output, timedOut }); });
  });
}

/** Get the commit into an empty folder: from a local clone when given, otherwise from GitHub. */
export function checkout({ workspace, sha, repoPath, cloneUrl, token, git = "git" }) {
  const run = (args, options = {}) => {
    const out = spawnSync(git, args, { encoding: "utf8", ...options });
    if (out.status !== 0) throw new RunError(`git ${args.filter((a) => !/^http\.extraheader/i.test(a) && !a.includes("AUTHORIZATION")).join(" ")} failed: ${(out.stderr || out.stdout || "").trim().split("\n").pop()}`);
    return out.stdout;
  };
  run(["init", "-q", workspace]);
  const inside = ["-C", workspace];
  if (repoPath) {
    const source = resolve(repoPath);
    if (!existsSync(source)) throw new RunError(`No folder at ${repoPath}.`);
    const has = spawnSync(git, ["-C", source, "cat-file", "-e", `${sha}^{commit}`]).status === 0;
    if (!has) throw new RunError(`The commit ${sha.slice(0, 7)} is not in ${repoPath}. Fetch it there first (git fetch origin ${sha}), or leave out --repo to fetch from GitHub.`);
    run([...inside, "fetch", "-q", "--depth", "1", source, sha]);
  } else {
    // the token goes in a header for this one command, never in the address or the saved config
    const auth = token ? ["-c", `http.extraheader=AUTHORIZATION: bearer ${token}`] : [];
    run([...auth, ...inside, "fetch", "-q", "--depth", "1", cloneUrl, sha], { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  }
  run([...inside, "-c", "advice.detachedHead=false", "checkout", "-q", "FETCH_HEAD"]);
}

function readPairs(file) {
  // the GITHUB_ENV and GITHUB_OUTPUT file format: NAME=value, or NAME<<MARK ... MARK for several lines
  const out = {};
  if (!existsSync(file)) return out;
  const lines = readFileSync(file, "utf8").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const heredoc = /^([A-Za-z_][\w-]*)<<(.+)$/.exec(lines[i]);
    if (heredoc) { const body = []; i++; while (i < lines.length && lines[i] !== heredoc[2]) body.push(lines[i++]); out[heredoc[1]] = body.join("\n"); continue; }
    const pair = /^([A-Za-z_][\w-]*)=(.*)$/.exec(lines[i]);
    if (pair) out[pair[1]] = pair[2];
  }
  return out;
}

/**
 * @param {object} thePlan from workflow.plan
 * @param {{runner: "docker"|"host", record: object, repoPath?: string, token?: string|null, network?: boolean,
 *          timeoutMs?: number, keep?: boolean, onEvent?: (e: object) => void, docker?: string, signal?: AbortSignal}} options
 */
export async function execute(thePlan, options) {
  const { runner, record, onEvent = () => {}, docker = "docker" } = options;
  const home = mkdtempSync(join(tmpdir(), "rewindci-"));
  const workspace = join(home, "workspace"), files = join(home, "files");
  mkdirSync(workspace); mkdirSync(files);
  const inContainer = runner === "docker";
  const mount = (path) => (inContainer ? path.replace(home, "/github/rewind") : path);
  const env = { CI: "true", GITHUB_ACTIONS: "true", GITHUB_WORKSPACE: inContainer ? "/github/workspace" : workspace, GITHUB_SHA: record.run.head_sha, GITHUB_REPOSITORY: `${record.owner}/${record.repo}`, GITHUB_REF_NAME: record.run.head_branch ?? "", GITHUB_EVENT_NAME: record.run.event ?? "push", RUNNER_OS: "Linux", RUNNER_TEMP: "/tmp", ...thePlan.env };
  thePlan.contexts.github = { ...thePlan.contexts.github, workspace: env.GITHUB_WORKSPACE };
  // on the host there is no image, so the plan's notes about the image and toolchains don't apply
  const differences = inContainer ? [...thePlan.differences] : ["the steps ran straight on this machine, not in a container, so they used this machine's tools and versions, not GitHub's", ...thePlan.differences.filter((d) => !d.startsWith("the image is") && !/was not installed|so nothing was installed/.test(d))];
  const paths = [], outputs = {}, state = { failed: false }, results = [];
  let container = null;
  const cleanup = () => {
    if (container) spawnSync(docker, ["rm", "-f", container], { stdio: "ignore" });
    if (!options.keep) rmSync(home, { recursive: true, force: true });
  };

  try {
    if (inContainer) {
      const probe = spawnSync(docker, ["version", "--format", "{{.Server.Version}}"], { encoding: "utf8" });
      if (probe.error || probe.status !== 0) throw new RunError(`Docker is not running or not installed (${(probe.stderr || probe.error?.message || "").trim().split("\n")[0]}). Start it, or pass --runner host to run the steps straight on this machine.`);
      container = `rewindci-${Date.now().toString(36)}`;
      const started = spawnSync(docker, ["run", "-d", "--name", container, ...(options.network === false ? ["--network", "none"] : []), "-v", `${workspace}:/github/workspace`, "-v", `${home}:/github/rewind`, "-w", "/github/workspace", "--entrypoint", "tail", thePlan.image, "-f", "/dev/null"], { encoding: "utf8" });
      if (started.status !== 0) throw new RunError(`Could not start a container from ${thePlan.image}: ${started.stderr.trim().split("\n").pop()}`);
      onEvent({ type: "container", image: thePlan.image });
    }
    for (const step of thePlan.steps) {
      const result = { number: step.number, name: step.name, kind: step.kind, outcome: "passed", exitCode: null, output: "", seconds: 0, note: step.note ?? null };
      results.push(result);
      const go = decide(step.if, { ...thePlan.contexts, env, steps: outputs }, state, thePlan.notes);
      if (go === false) { result.outcome = state.failed ? "not reached" : "skipped by its condition"; onEvent({ type: "step", ...result }); continue; }
      if (go === null) differences.push(`the condition on step ${step.number} (${step.if}) could not be decided locally, so the step was run`);
      const began = Date.now();
      if (step.kind === "checkout") {
        try { checkout({ workspace, sha: record.run.head_sha, repoPath: options.repoPath, cloneUrl: record.cloneUrl, token: options.token }); result.note = `commit ${record.run.head_sha.slice(0, 7)} from ${options.repoPath ? "the local clone" : "GitHub"}`; }
        catch (error) { throw new RunError(`Could not check out the commit: ${error.message}`); }
      } else if (step.kind === "toolchain") {
        if (inContainer) result.outcome = step.missing ? "not run" : "provided by the image";
        else { result.outcome = "not run"; result.note = "this machine's own version is used"; }
      }
      else if (step.kind === "skipped") { result.outcome = "not run"; result.note = step.harmless ? "does not affect whether the job passes" : "rewindci does not run this action"; }
      else {
        const shell = SHELLS[step.shell.split(" ")[0]];
        if (!shell) throw new RunError(`Step ${step.number} uses the shell ${step.shell}, which rewindci can't run.`);
        const ready = prepare(step, thePlan, env, outputs);
        const script = join(files, `step-${step.number}.sh`), envFile = join(files, `env-${step.number}`), outFile = join(files, `out-${step.number}`), pathFile = join(files, `path-${step.number}`);
        writeFileSync(script, ready.script); for (const f of [envFile, outFile, pathFile]) writeFileSync(f, "");
        const stepEnv = { ...env, ...ready.env, GITHUB_ENV: mount(envFile), GITHUB_OUTPUT: mount(outFile), GITHUB_PATH: mount(pathFile), GITHUB_STEP_SUMMARY: "/dev/null" };
        const cwd = ready.cwd ? (isAbsolute(ready.cwd) ? ready.cwd : join(inContainer ? "/github/workspace" : workspace, ready.cwd)) : inContainer ? "/github/workspace" : workspace;
        onEvent({ type: "start", number: step.number, name: step.name });
        let ran;
        if (inContainer) {
          const prefix = paths.length ? `export PATH="${paths.join(":")}:$PATH"; ` : "";
          ran = await capture(docker, ["exec", "-w", cwd, ...Object.entries(stepEnv).flatMap(([k, v]) => ["-e", `${k}=${v}`]), container, "bash", "-c", `${prefix}exec ${shell.join(" ")} ${mount(script)}`], { timeoutMs: options.timeoutMs, onOutput: options.onOutput, signal: options.signal });
        } else {
          const base = Object.fromEntries(["PATH", "HOME", "LANG", "TERM", "USER", "TMPDIR", "SHELL"].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
          ran = await capture(shell[0], [...shell.slice(1), script], { cwd, env: { ...base, ...stepEnv, PATH: [...paths, base.PATH].join(":") }, timeoutMs: options.timeoutMs, onOutput: options.onOutput, signal: options.signal });
        }
        result.exitCode = ran.exitCode; result.output = ran.output.slice(-KEEP);
        if (ran.timedOut) result.note = `stopped after ${Math.round(options.timeoutMs / 1000)}s`;
        Object.assign(env, readPairs(envFile));
        if (step.id) outputs[step.id] = { outputs: readPairs(outFile), outcome: ran.exitCode === 0 ? "success" : "failure" };
        paths.unshift(...readFileSync(pathFile, "utf8").split("\n").filter(Boolean));
        if (ran.exitCode !== 0) {
          if (step.continueOnError) { result.outcome = "failed, allowed to continue"; }
          else { result.outcome = "failed"; state.failed = true; }
        }
      }
      result.seconds = Math.round((Date.now() - began) / 100) / 10;
      onEvent({ type: "step", ...result, output: undefined });
    }
    for (const note of thePlan.notes) differences.push(note);
    return { steps: results, differences, workspace: options.keep ? workspace : null, runner };
  } finally { cleanup(); }
}

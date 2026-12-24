// Turns a workflow file plus the name of the job that failed into a plan: the image, the environment
// and the steps to run, and a list of every way the local run will differ from the real one.
import { parse } from "./yaml.mjs";

export class PlanError extends Error {}

const TOOLCHAINS = {
  "actions/setup-node": { input: "node-version", image: (v) => `node:${String(v).replace(/^v/, "").replace(/\.x$/, "").replace(/^lts\/.*|^latest$|^node$/, "lts")}-bookworm`, label: "Node.js" },
  "actions/setup-python": { input: "python-version", image: (v) => `python:${String(v).replace(/\.x$/, "")}-bookworm`, label: "Python" },
  "actions/setup-go": { input: "go-version", image: (v) => `golang:${String(v).replace(/\.x$/, "")}-bookworm`, label: "Go" },
  "actions/setup-java": { input: "java-version", image: (v) => `eclipse-temurin:${v}-jdk`, label: "Java" },
  "ruby/setup-ruby": { input: "ruby-version", image: (v) => `ruby:${v}-bookworm`, label: "Ruby" },
};
// actions that only speed a run up or publish its results; leaving them out cannot change whether the job fails
const HARMLESS = ["actions/cache", "actions/upload-artifact", "actions/upload-pages-artifact", "codecov/codecov-action", "actions/github-script@never", "github/codeql-action/upload-sarif", "actions/stale", "actions/labeler"];
const DEFAULT_IMAGE = "ubuntu:24.04";

const text = (value) => (value === null || value === undefined ? "" : String(value));

/** Look up a dotted name such as matrix.node in the contexts. @returns the value, or undefined if the context is not known */
function lookup(name, contexts) {
  const [root, ...rest] = name.split(".");
  if (!(root in contexts)) return undefined;
  let value = contexts[root];
  for (const part of rest) { if (value === null || typeof value !== "object") return ""; value = value[part]; }
  return value ?? "";
}

function operand(source, contexts, notes) {
  const s = source.trim();
  if (/^'.*'$/.test(s)) return s.slice(1, -1).replace(/''/g, "'");
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  if (s === "true" || s === "false") return s === "true";
  if (s === "null") return null;
  if (/^[A-Za-z_][\w-]*(\.[\w-]+)*$/.test(s)) {
    if (s.startsWith("secrets.")) { notes.add(`secret ${s.slice(8)} is not available locally and was left empty`); return ""; }
    const value = lookup(s, contexts);
    if (value === undefined) { notes.add(`${s} is not known locally and was left empty`); return ""; }
    return value;
  }
  return undefined;
}

/** Fill in ${{ ... }} in a string. Anything that can't be worked out locally becomes empty and is noted. */
export function fill(value, contexts, notes) {
  if (typeof value !== "string" || !value.includes("${{")) return value;
  const whole = /^\$\{\{([^}]*)\}\}$/.exec(value.trim());
  const one = (inner) => {
    const got = operand(inner, contexts, notes);
    if (got !== undefined) return got;
    const either = inner.split("||").map((part) => operand(part, contexts, notes));
    if (either.every((part) => part !== undefined)) return either.find((part) => part !== "" && part !== null && part !== false && part !== 0) ?? "";
    notes.add(`the expression \${{ ${inner.trim()} }} could not be worked out locally and was left empty`);
    return "";
  };
  if (whole) return one(whole[1]);
  return value.replace(/\$\{\{([^}]*)\}\}/g, (all, inner) => text(one(inner)));
}

/** Decide an `if:` condition. @returns true, false, or null when it can't be decided locally. */
export function decide(condition, contexts, state, notes) {
  if (condition === undefined || condition === null || condition === "") return state.failed ? false : true;
  let source = String(condition).trim().replace(/^\$\{\{([\s\S]*)\}\}$/, "$1").trim();
  const usesStatus = /\b(always|failure|success|cancelled)\(\)/.test(source);
  const term = (raw) => {
    let t = raw.trim(), negate = false;
    while (t.startsWith("!")) { negate = !negate; t = t.slice(1).trim(); }
    let value;
    if (t === "always()") value = true;
    else if (t === "failure()") value = state.failed;
    else if (t === "success()") value = !state.failed;
    else if (t === "cancelled()") value = false;
    else {
      const compare = /^(.+?)\s*(==|!=)\s*(.+)$/.exec(t);
      if (compare) {
        const a = operand(compare[1], contexts, notes), b = operand(compare[3], contexts, notes);
        if (a === undefined || b === undefined) return null;
        const same = text(a).toLowerCase() === text(b).toLowerCase();
        value = compare[2] === "==" ? same : !same;
      } else {
        const got = operand(t, contexts, notes);
        if (got === undefined) return null;
        value = Boolean(got) && got !== "false";
      }
    }
    return negate ? !value : value;
  };
  if (/[()]/.test(source.replace(/\b(always|failure|success|cancelled)\(\)/g, ""))) return null;
  let any = false, unknown = false;
  for (const group of source.split("||")) {
    let all = true;
    for (const piece of group.split("&&")) { const got = term(piece); if (got === null) { unknown = true; all = null; break; } if (!got) { all = false; break; } }
    if (all === true) any = true;
  }
  if (!any && unknown) return null;
  // without a status function, a step also needs everything before it to have passed
  return usesStatus ? any : any && !state.failed;
}

export function combinations(matrix) {
  if (!matrix || typeof matrix !== "object") return [{}];
  const { include = [], exclude = [], ...axes } = matrix;
  let combos = [{}];
  for (const [key, values] of Object.entries(axes)) {
    if (!Array.isArray(values)) throw new PlanError(`The matrix value for ${key} is worked out at run time, so the matrix can't be rebuilt from the file.`);
    combos = combos.flatMap((combo) => values.map((value) => ({ ...combo, [key]: value })));
  }
  const matches = (combo, partial) => Object.entries(partial).every(([k, v]) => !(k in axes) || text(combo[k]) === text(v));
  combos = combos.filter((combo) => !exclude.some((x) => Object.entries(x).every(([k, v]) => text(combo[k]) === text(v))));
  const extra = [];
  for (const item of Array.isArray(include) ? include : []) {
    const hits = combos.filter((combo) => Object.keys(item).some((k) => k in axes) && matches(combo, item));
    if (hits.length) { for (const hit of hits) for (const [k, v] of Object.entries(item)) { if (!(k in axes)) hit[k] = v; } }
    else extra.push({ ...item });
  }
  return [...combos, ...extra];
}

/** The name GitHub shows for a job: its name, then the matrix values in brackets unless the name uses them itself. */
export function displayName(key, job, combo, axes) {
  const notes = new Set();
  const base = job.name ? text(fill(job.name, { matrix: combo, github: {}, env: {} }, notes)) : key;
  const values = axes.filter((k) => k in combo).map((k) => (typeof combo[k] === "object" ? JSON.stringify(combo[k]) : text(combo[k])));
  return job.name && /\$\{\{/.test(job.name) ? base : values.length ? `${base} (${values.join(", ")})` : base;
}

/** Find which job in the file, and which matrix combination, the failed job's name refers to. */
export function locate(workflow, jobName) {
  const jobs = workflow?.jobs;
  if (!jobs || typeof jobs !== "object") throw new PlanError("The workflow file has no jobs.");
  const seen = [];
  for (const [key, job] of Object.entries(jobs)) {
    const matrix = job?.strategy?.matrix;
    if (typeof matrix === "string") { if (jobName === key || jobName.startsWith((job.name ?? key) + " (")) throw new PlanError(`The matrix for ${key} is worked out at run time, so the failed job's values can't be rebuilt from the file.`); continue; }
    const { include, exclude, ...axes } = matrix ?? {};
    for (const combo of combinations(matrix)) {
      const name = displayName(key, job, combo, Object.keys(axes));
      seen.push(name);
      if (name === jobName) return { key, job, matrix: combo };
    }
  }
  throw new PlanError(`No job in the workflow file is called "${jobName}". The file has: ${seen.join("; ")}.`);
}

/**
 * @param {string} source the workflow file's text
 * @param {{jobName: string, github?: object, image?: string}} options
 */
export function plan(source, { jobName, github = {}, image } = {}) {
  const workflow = parse(source);
  const { key, job, matrix } = locate(workflow, jobName);
  if (job.uses) throw new PlanError(`The job ${key} calls a reusable workflow (${job.uses}). rewindci rebuilds jobs made of steps; open the failed job inside the called workflow instead.`);
  const notes = new Set(), differences = [];
  const base = { matrix, github: { workspace: "/github/workspace", event_name: "push", ...github }, runner: { os: "Linux", arch: "X64", temp: "/tmp" }, vars: {}, inputs: {}, needs: {}, steps: {}, strategy: {} };
  const env = {};
  const addEnv = (map, into, contexts) => { for (const [k, v] of Object.entries(map ?? {})) into[k] = text(fill(text(v), contexts, notes)); };
  addEnv(workflow.env, env, { ...base, env });
  addEnv(job.env, env, { ...base, env });
  const runsOn = fill(typeof job["runs-on"] === "string" ? job["runs-on"] : JSON.stringify(job["runs-on"] ?? ""), base, notes);
  if (/windows|macos/i.test(text(runsOn))) throw new PlanError(`The job runs on ${runsOn}. rewindci rebuilds Linux jobs in a Linux container and can't stand in for Windows or macOS.`);

  let chosen = image ?? null, source_ = image ? "you chose it" : null;
  const container = typeof job.container === "string" ? job.container : job.container?.image;
  if (!chosen && container) { chosen = text(fill(container, base, notes)); source_ = "the job's own container"; }
  if (job.services) differences.push(`service containers were not started: ${Object.keys(job.services).join(", ")}`);
  const defaults = job.defaults?.run ?? workflow.defaults?.run ?? {};

  const steps = [];
  const rawSteps = Array.isArray(job.steps) ? job.steps : [];
  rawSteps.forEach((step, index) => {
    const number = index + 1;
    const common = { number, id: step.id ?? null, if: step.if ?? null, continueOnError: step["continue-on-error"] === true, raw: step };
    if (step.run !== undefined) {
      steps.push({ ...common, kind: "run", name: step.name ?? `Run ${String(step.run).trim().split("\n")[0]}`, shell: step.shell ?? defaults.shell ?? "bash", cwd: step["working-directory"] ?? defaults["working-directory"] ?? null });
      return;
    }
    const [action] = String(step.uses ?? "").split("@");
    const name = step.name ?? `Run ${step.uses}`;
    if (action === "actions/checkout") { steps.push({ ...common, kind: "checkout", name }); return; }
    const tool = TOOLCHAINS[action];
    if (tool) {
      const version = text(fill(text(step.with?.[tool.input] ?? ""), base, notes));
      const wanted = version ? tool.image(version) : null;
      if (!chosen && wanted) { chosen = wanted; source_ = `${step.uses} asks for ${tool.label} ${version}`; steps.push({ ...common, kind: "toolchain", name, note: `${tool.label} ${version} comes from the image ${wanted}` }); }
      else {
        const why = wanted ? `${tool.label} ${version} was not installed: the image is ${chosen} because ${source_}` : `${step.uses} names no version${step.with?.[`${tool.input}-file`] ? " (it reads a version file)" : ""}, so nothing was installed`;
        differences.push(why);
        steps.push({ ...common, kind: "toolchain", name, note: why, missing: true });
      }
      return;
    }
    const harmless = HARMLESS.some((h) => action === h || action.startsWith(h + "/"));
    if (!harmless) differences.push(`the action ${step.uses} (step ${number}) was not run; if later steps need what it does, the result can differ`);
    steps.push({ ...common, kind: "skipped", name, harmless, uses: step.uses });
  });
  if (!chosen) { chosen = DEFAULT_IMAGE; source_ = "no container or toolchain is named in the job"; }
  differences.unshift(`the image is ${chosen} (${source_}), not GitHub's ${text(runsOn) || "runner"} image, so preinstalled tools differ`);
  return { jobKey: key, jobName, matrix, runsOn: text(runsOn), image: chosen, imageWhy: source_, env, contexts: base, steps, differences, notes };
}

/** Prepare one run step just before it executes, when the environment and earlier outputs are known. */
export function prepare(step, thePlan, env, outputs) {
  const contexts = { ...thePlan.contexts, env, steps: outputs };
  const notes = thePlan.notes;
  const stepEnv = {};
  for (const [k, v] of Object.entries(step.raw.env ?? {})) stepEnv[k] = text(fill(text(v), contexts, notes));
  return { script: text(fill(String(step.raw.run), { ...contexts, env: { ...env, ...stepEnv } }, notes)), env: stepEnv, cwd: step.cwd ? text(fill(step.cwd, contexts, notes)) : null };
}

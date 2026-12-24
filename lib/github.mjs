// Reads the record of a failed run from GitHub's REST API, or from a folder of saved files.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export class FetchError extends Error {}

/** Accepts .../actions/runs/<run>, .../actions/runs/<run>/job/<job> and .../actions/runs/<run>/attempts/<n>. */
export function parseUrl(url) {
  const match = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/actions\/runs\/(\d+)(?:\/attempts\/(\d+))?(?:\/jobs?\/(\d+))?(?:[/?#].*)?$/.exec(String(url).trim());
  if (!match) throw new FetchError(`That is not a GitHub Actions run address: ${url}\nIt should look like https://github.com/owner/repo/actions/runs/123456789 or .../runs/123456789/job/987654321.`);
  return { owner: match[1], repo: match[2], runId: match[3], attempt: match[4] ?? null, jobId: match[5] ?? null };
}

export function token(env = process.env) {
  if (env.GITHUB_TOKEN || env.GH_TOKEN) return env.GITHUB_TOKEN || env.GH_TOKEN;
  try { return execFileSync("gh", ["auth", "token"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim() || null; } catch { return null; }
}

/** @param {{fetch?: typeof fetch, token?: string|null}} [options] */
export async function load(url, options = {}) {
  const where = parseUrl(url);
  const doFetch = options.fetch ?? fetch;
  const headers = { "accept": "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "rewindci", ...(options.token ? { authorization: `Bearer ${options.token}` } : {}) };
  const api = `https://api.github.com/repos/${where.owner}/${where.repo}`;
  const get = async (path, accept) => {
    const response = await doFetch(path.startsWith("http") ? path : api + path, { headers: accept ? { ...headers, accept } : headers, redirect: "follow" });
    if (response.status === 401 && options.token) throw new FetchError("GitHub rejected the token (401). It may have expired. Set a working GITHUB_TOKEN, or sign in again with the gh command.");
    if (response.status === 401 || response.status === 403) throw new FetchError(`GitHub refused the request (${response.status}). ${options.token ? "The token can't read this repository's Actions data; it needs the actions:read permission." : "Set GITHUB_TOKEN, or sign in with the gh command, so rewindci can read the run."}`);
    if (response.status === 404) throw new FetchError(`GitHub has nothing at ${path.replace(api, "")}. The run may be private${options.token ? "" : " (no token is set)"}, deleted, or its logs may have expired.`);
    if (response.status === 410) return null;
    if (!response.ok) throw new FetchError(`GitHub answered ${response.status} for ${path.replace(api, "")}.`);
    return response;
  };
  const run = await (await get(`/actions/runs/${where.runId}`)).json();
  const jobsPath = where.attempt ? `/actions/runs/${where.runId}/attempts/${where.attempt}/jobs?per_page=100` : `/actions/runs/${where.runId}/jobs?filter=latest&per_page=100`;
  const jobs = (await (await get(jobsPath)).json()).jobs ?? [];
  const workflowPath = String(run.path ?? "").split("@")[0];
  if (!workflowPath.endsWith(".yml") && !workflowPath.endsWith(".yaml")) throw new FetchError(`This run was not started from a workflow file in the repository (${run.path || "no path"}), so there is no job to rebuild.`);
  const workflow = await (await get(`/contents/${workflowPath.split("/").map(encodeURIComponent).join("/")}?ref=${run.head_sha}`, "application/vnd.github.raw+json")).text();
  const record = { ...where, run: { head_sha: run.head_sha, head_branch: run.head_branch, event: run.event, path: workflowPath, run_attempt: run.run_attempt, conclusion: run.conclusion, html_url: run.html_url }, jobs: jobs.map(slim), workflow, log: null, cloneUrl: `https://github.com/${where.owner}/${where.repo}.git` };
  const job = pick(record, options.job);
  if (job) {
    try { const response = await get(`/actions/jobs/${job.id}/logs`, "*/*"); record.log = response ? await response.text() : null; }
    catch (error) { record.logError = error.message; }
  }
  return record;
}

const slim = (job) => ({ id: job.id, name: job.name, conclusion: job.conclusion, steps: (job.steps ?? []).map((s) => ({ number: s.number, name: s.name, conclusion: s.conclusion })) });

/** The job to rebuild: the one in the address, the one named, or the only one that failed. */
export function pick(record, wanted) {
  const failed = record.jobs.filter((job) => job.conclusion === "failure");
  if (record.jobId) { const hit = record.jobs.find((job) => String(job.id) === String(record.jobId)); if (hit) return hit; }
  if (wanted) {
    const hit = record.jobs.find((job) => job.name === wanted) ?? record.jobs.find((job) => job.name.toLowerCase().includes(wanted.toLowerCase()));
    if (!hit) throw new FetchError(`No job called "${wanted}" in this run. Jobs: ${record.jobs.map((j) => j.name).join("; ")}.`);
    return hit;
  }
  if (failed.length === 1) return failed[0];
  if (failed.length === 0) { if (!record.jobs.length) return null; throw new FetchError(`No job failed in this run (${record.jobs.map((j) => `${j.name}: ${j.conclusion}`).join("; ")}). Name one with --job to rebuild it anyway.`); }
  throw new FetchError(`${failed.length} jobs failed in this run. Choose one with --job, or open the job on GitHub and pass its address:\n${failed.map((j) => `  ${j.name}`).join("\n")}`);
}

/** GitHub numbers its own "Set up job" step 1, so the workflow file's step n is usually step n + 1 in the record. */
export function failedStep(job) {
  const step = (job?.steps ?? []).find((s) => s.conclusion === "failure");
  if (!step) return null;
  const setup = job.steps[0]?.name === "Set up job" ? 1 : 0;
  const extras = job.steps.filter((s) => s.number < step.number && /^(Initialize containers|Pull .* image|Build .* image)/.test(s.name)).length;
  return { number: step.number - setup - extras, name: step.name, recordNumber: step.number };
}

/** A folder holding record.json (owner, repo, run, jobs), workflow.yml and optionally job.log. */
export function fromFolder(dir) {
  const read = (name) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : null);
  const meta = read("record.json");
  if (!meta) throw new FetchError(`${dir} has no record.json.`);
  return { ...JSON.parse(meta), workflow: read("workflow.yml"), log: read("job.log") };
}

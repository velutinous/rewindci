import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { failedStep, FetchError, fromFolder, load, parseUrl, pick } from "../lib/github.mjs";
import { execute } from "../lib/run.mjs";
import { failingSection, judge, signature } from "../lib/verdict.mjs";
import { combinations, decide, fill, locate, plan, PlanError } from "../lib/workflow.mjs";
import { parse, YamlError } from "../lib/yaml.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const demo = join(root, "examples", "demo");
const bin = join(root, "bin", "rewindci.mjs");
const workflow = readFileSync(join(demo, "workflow.yml"), "utf8");

function repo(change) {
  const dir = mkdtempSync(join(tmpdir(), "rewindci-test-"));
  cpSync(join(demo, "project"), dir, { recursive: true });
  change?.(dir);
  const git = (...a) => spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8" });
  git("init", "-q"); git("add", "-A"); git("commit", "-q", "-m", "x");
  return { dir, sha: git("rev-parse", "HEAD").stdout.trim() };
}
const record = (sha) => { const r = fromFolder(demo); r.run.head_sha = sha; return r; };

test("YAML: maps, lists, flow forms, quotes, comments and block text", () => {
  const doc = parse(`a: 1 # one\nb: "x: y"\nc: 'it''s'\nd: [1, "two", three]\ne: { k: v, n: 2 }\nf:\n  - x\n  - name: n\n    run: |\n      line 1\n      line 2 # kept\n  -\n    deep: true\ng: >-\n  folded\n  text\nh:\nurl: http://example.com/a#b\n`);
  assert.deepEqual(doc, { a: 1, b: "x: y", c: "it's", d: [1, "two", "three"], e: { k: "v", n: 2 }, f: ["x", { name: "n", run: "line 1\nline 2 # kept\n" }, { deep: true }], g: "folded text", h: null, url: "http://example.com/a#b" });
  assert.deepEqual(parse("jobs:\n  a:\n    steps:\n    - run: x\n    - run: y\n"), { jobs: { a: { steps: [{ run: "x" }, { run: "y" }] } } });
});

test("YAML it can't read is refused, not guessed at", () => {
  assert.throws(() => parse("a: &anchor 1\nb: *anchor\n"), YamlError);
  assert.throws(() => parse("a:\n  b: 1\n    c: 2\n"), /Unexpected indentation/);
  assert.throws(() => parse("a: [1, 2\n"), YamlError);
});

test("expressions are filled from what is known; secrets and unknowns become empty and are noted", () => {
  const notes = new Set(), contexts = { matrix: { node: 22, os: "ubuntu-latest" }, env: { A: "b" }, github: { sha: "abc" } };
  assert.equal(fill("node ${{ matrix.node }} on ${{matrix.os}} at ${{ github.sha }}", contexts, notes), "node 22 on ubuntu-latest at abc");
  assert.equal(fill("${{ matrix.node }}", contexts, notes), 22);
  assert.equal(fill("${{ matrix.missing || 'fallback' }}", contexts, notes), "fallback");
  assert.equal(notes.size, 0);
  assert.equal(fill("t=${{ secrets.NPM_TOKEN }};", contexts, notes), "t=;");
  assert.equal(fill("${{ hashFiles('**/lock') }}", contexts, notes), "");
  assert.deepEqual([...notes], ["secret NPM_TOKEN is not available locally and was left empty", "the expression ${{ hashFiles('**/lock') }} could not be worked out locally and was left empty"]);
});

test("step conditions: status functions, comparisons, and null when it can't be decided", () => {
  const ctx = { matrix: { node: 22 }, env: {}, github: { event_name: "push" } }, notes = new Set();
  const ok = { failed: false }, bad = { failed: true };
  assert.deepEqual([decide(null, ctx, ok, notes), decide(null, ctx, bad, notes)], [true, false]);
  assert.deepEqual([decide("always()", ctx, bad, notes), decide("failure()", ctx, ok, notes), decide("failure()", ctx, bad, notes), decide("${{ !cancelled() }}", ctx, bad, notes)], [true, false, true, true]);
  assert.deepEqual([decide("matrix.node == 22", ctx, ok, notes), decide("matrix.node == 20", ctx, ok, notes), decide("matrix.node == 22", ctx, bad, notes)], [true, false, false]);
  assert.equal(decide("github.event_name == 'push' && matrix.node != 20", ctx, ok, notes), true);
  assert.equal(decide("github.event_name == 'pull_request' || matrix.node == 22", ctx, ok, notes), true);
  assert.equal(decide("contains(github.ref, 'release')", ctx, ok, notes), null);
});

test("matrix: every combination, with include and exclude", () => {
  assert.deepEqual(combinations({ os: ["a", "b"], node: [20, 22] }).length, 4);
  assert.deepEqual(combinations({ node: [20, 22], include: [{ node: 22, coverage: true }, { node: 24 }], exclude: [{ node: 20 }] }), [{ node: 22, coverage: true }, { node: 24 }]);
  assert.deepEqual(combinations(undefined), [{}]);
  assert.throws(() => combinations({ node: "${{ fromJson(needs.x.outputs.v) }}" }), PlanError);
});

test("the failed job's name is matched back to its job and matrix values", () => {
  const doc = parse("jobs:\n  test:\n    strategy:\n      matrix:\n        os: [ubuntu-latest]\n        node: [20, 22]\n    steps: []\n  lint:\n    name: Lint code\n    steps: []\n  named:\n    name: Node ${{ matrix.v }}\n    strategy:\n      matrix:\n        v: [1, 2]\n    steps: []\n");
  assert.deepEqual(locate(doc, "test (ubuntu-latest, 22)").matrix, { os: "ubuntu-latest", node: 22 });
  assert.equal(locate(doc, "Lint code").key, "lint");
  assert.deepEqual(locate(doc, "Node 2").matrix, { v: 2 });
  assert.throws(() => locate(doc, "deploy"), /No job in the workflow file is called "deploy". The file has: test \(ubuntu-latest, 20\)/);
});

test("plan: image from the toolchain, steps classified, every difference listed", () => {
  const p = plan(workflow, { jobName: "test (22)" });
  assert.equal(p.image, "node:22-bookworm");
  assert.deepEqual(p.steps.map((s) => [s.kind, s.name]), [["checkout", "Run actions/checkout@v4"], ["toolchain", "Run actions/setup-node@v4"], ["run", "Lint"], ["run", "Test"], ["skipped", "Run actions/upload-artifact@v4"]]);
  assert.equal(p.steps[4].harmless, true);
  assert.equal(p.differences.length, 1);
  const busy = plan("env:\n  A: ${{ secrets.KEY }}\njobs:\n  build:\n    runs-on: ubuntu-latest\n    container: python:3.12\n    services:\n      db:\n        image: postgres:16\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 20\n      - uses: docker/login-action@v3\n      - run: make\n        working-directory: app\n", { jobName: "build" });
  assert.equal(busy.image, "python:3.12");
  assert.deepEqual(busy.differences, ["the image is python:3.12 (the job's own container), not GitHub's ubuntu-latest image, so preinstalled tools differ", "service containers were not started: db", "Node.js 20 was not installed: the image is python:3.12 because the job's own container", "the action docker/login-action@v3 (step 2) was not run; if later steps need what it does, the result can differ"]);
  assert.ok(busy.notes.has("secret KEY is not available locally and was left empty"));
  assert.equal(plan(workflow, { jobName: "test (20)", image: "my/image:1" }).image, "my/image:1");
});

test("plan refuses what it can't stand in for", () => {
  assert.throws(() => plan("jobs:\n  a:\n    runs-on: windows-latest\n    steps: []\n", { jobName: "a" }), /can't stand in for Windows or macOS/);
  assert.throws(() => plan("jobs:\n  a:\n    uses: org/repo/.github/workflows/x.yml@main\n", { jobName: "a" }), /reusable workflow/);
});

test("run addresses are read, and anything else is refused", () => {
  assert.deepEqual(parseUrl("https://github.com/o/r/actions/runs/12/job/34?pr=5"), { owner: "o", repo: "r", runId: "12", attempt: null, jobId: "34" });
  assert.deepEqual(parseUrl("https://github.com/o/r.x/actions/runs/12/attempts/2"), { owner: "o", repo: "r.x", runId: "12", attempt: "2", jobId: null });
  for (const bad of ["https://github.com/o/r/pull/1", "https://gitlab.com/o/r/actions/runs/1", "file:///etc/passwd", "12345"]) assert.throws(() => parseUrl(bad), FetchError);
});

function fakeGitHub({ log = "LOG", status = {} } = {}) {
  const seen = [];
  const fetch = async (url, init) => {
    seen.push({ url, auth: init.headers.authorization });
    const path = url.replace("https://api.github.com/repos/o/r", "");
    const reply = (body, code = 200) => ({ status: code, ok: code < 300, json: async () => body, text: async () => body });
    for (const [part, code] of Object.entries(status)) if (path.includes(part)) return reply("", code);
    if (path === "/actions/runs/12") return reply({ head_sha: "a".repeat(40), head_branch: "main", event: "push", path: ".github/workflows/ci.yml", run_attempt: 1, conclusion: "failure" });
    if (path.startsWith("/actions/runs/12/jobs")) return reply({ jobs: [{ id: 34, name: "test (22)", conclusion: "failure", steps: [{ number: 1, name: "Set up job", conclusion: "success" }, { number: 5, name: "Test", conclusion: "failure" }] }, { id: 35, name: "test (20)", conclusion: "success", steps: [] }] });
    if (path.startsWith("/contents/.github/workflows/ci.yml?ref=" + "a".repeat(40))) return reply(workflow);
    if (path === "/actions/jobs/34/logs") return reply(log);
    return reply("", 404);
  };
  return { fetch, seen };
}

test("a run is loaded from GitHub's API: run, jobs, workflow file at that commit, and the job's log", async () => {
  const gh = fakeGitHub();
  const r = await load("https://github.com/o/r/actions/runs/12", { fetch: gh.fetch, token: "FAKE-SENTINEL-TOKEN" });
  assert.deepEqual([r.run.head_sha.length, r.jobs.length, r.log, r.workflow === workflow], [40, 2, "LOG", true]);
  assert.ok(gh.seen.every((call) => call.auth === "Bearer FAKE-SENTINEL-TOKEN" && !call.url.includes("FAKE-SENTINEL")), "the token travels in a header, never in an address");
  assert.doesNotMatch(JSON.stringify(r), /FAKE-SENTINEL/);
  assert.deepEqual(failedStep(pick(r)), { number: 4, name: "Test", recordNumber: 5 });
});

test("GitHub errors are explained: no access, missing run, and a log that can't be read", async () => {
  await assert.rejects(load("https://github.com/o/r/actions/runs/12", { fetch: fakeGitHub({ status: { "/actions/runs/12": 403 } }).fetch }), /Set GITHUB_TOKEN, or sign in with the gh command/);
  await assert.rejects(load("https://github.com/o/r/actions/runs/12", { fetch: fakeGitHub({ status: { "/actions/runs/12": 404 } }).fetch, token: "x" }), /private, deleted, or its logs may have expired/);
  const noLog = await load("https://github.com/o/r/actions/runs/12", { fetch: fakeGitHub({ status: { "/logs": 403 } }).fetch });
  assert.equal(noLog.log, null);
  assert.match(noLog.logError, /GitHub refused the request/);
});

test("choosing the job: the only failure, a named one, or a clear question when several failed", () => {
  const jobs = [{ id: 1, name: "a", conclusion: "failure" }, { id: 2, name: "b", conclusion: "failure" }, { id: 3, name: "c", conclusion: "success" }];
  assert.throws(() => pick({ jobs }), /2 jobs failed in this run. Choose one with --job/);
  assert.equal(pick({ jobs }, "b").id, 2);
  assert.equal(pick({ jobs, jobId: "3" }).id, 3);
  assert.equal(pick({ jobs: jobs.slice(1) }).id, 2);
  assert.throws(() => pick({ jobs: jobs.slice(2) }), /No job failed in this run/);
  assert.throws(() => pick({ jobs }, "zzz"), /No job called "zzz"/);
});

test("error signatures ignore timestamps, colours, paths, timings and numbers", () => {
  const ci = signature(failingSection(readFileSync(join(demo, "job.log"), "utf8")));
  assert.ok(ci.has("not ok # - the tenth item earns ten percent off"));
  const local = signature("\x1b[31mnot ok 7 - the tenth item earns ten percent off\x1b[0m (3.5ms)\n");
  assert.equal([...local].filter((l) => ci.has(l)).length, 1);
  const onGitHub = signature("2026-01-12T10:00:00.0000000Z Error: cannot open /home/runner/work/basket/basket/src/a.js at line 12\n");
  const here = signature("Error: cannot open /tmp/rewindci-abc123/workspace/src/a.js at line 97\n");
  assert.deepEqual([...onGitHub], ["error: cannot open src/a.js at line #"]);
  assert.deepEqual([...here], [...onGitHub], "checkout paths and numbers don't matter");
  assert.equal(signature("all good\n12 passing (3s)\n").size, 0);
});

const steps = (list) => list.map(([number, name, kind, outcome, output = "", exitCode = outcome === "failed" ? 1 : 0]) => ({ number, name, kind, outcome, output, exitCode }));
const ciLog = "2026-01-12T10:00:00Z ##[group]Run npm test\n2026-01-12T10:00:01Z Error: expected 900 but got 1000\n2026-01-12T10:00:01Z AssertionError: totals differ\n2026-01-12T10:00:02Z ##[error]Process completed with exit code 1.\n";
const ci = { failedStep: { number: 2, name: "Test" }, log: ciLog };

test("verdict: reproduced only when the same step fails with the same errors", () => {
  const same = judge(ci, { steps: steps([[1, "Build", "run", "passed"], [2, "Test", "run", "failed", "Error: expected 900 but got 1000\nAssertionError: totals differ\n"]]), differences: [] });
  assert.equal(same.verdict, "reproduced");
  assert.match(same.reasons.join("\n"), /2 of 2 distinctive error lines/);
  const partly = judge({ ...ci, log: ciLog.replace("AssertionError: totals differ", "AssertionError: totals differ\n2026-01-12T10:00:01Z TypeError: a is undefined\n2026-01-12T10:00:01Z fatal: cannot continue") }, { steps: steps([[2, "Test", "run", "failed", "Error: expected 900 but got 1000\n"]]), differences: [] });
  assert.equal(partly.verdict, "reproduced");
  assert.match(partly.summary, /some of the same errors/);
});

test("verdict: the same step failing with other errors is a different failure", () => {
  const other = judge(ci, { steps: steps([[2, "Test", "run", "failed", "sh: 1: jest: not found\nnpm error code 127\n", 127]]), differences: [] });
  assert.equal(other.verdict, "failed differently");
  assert.match(other.reasons.join("\n"), /0 of 2 distinctive error lines[\s\S]*GitHub 1, local 127/);
});

test("verdict: failing before the real step says the setup is missing something", () => {
  const early = judge(ci, { steps: steps([[1, "Build", "run", "failed", "make: not found"], [2, "Test", "run", "not reached"]]), differences: [] });
  assert.equal(early.verdict, "failed differently");
  assert.match(early.summary, /failed at step 1 \(Build\), before reaching step 2 \(Test\)/);
});

test("verdict: a local pass is 'not reproduced', and says whether the gaps could explain it", () => {
  const clean = judge(ci, { steps: steps([[1, "Build", "run", "passed"], [2, "Test", "run", "passed"]]), differences: [] });
  assert.equal(clean.verdict, "not reproduced");
  assert.match(clean.reasons[0], /varies between runs/);
  const gaps = judge(ci, { steps: steps([[2, "Test", "run", "passed"]]), differences: ["secret DB_URL is not available locally and was left empty"] });
  assert.match(gaps.reasons[0], /does not prove the code is fine/);
});

test("verdict: inconclusive when the failed step is an action, was never reached, or GitHub names none", () => {
  assert.equal(judge({ failedStep: { number: 1, name: "Run org/deploy@v1" }, log: null }, { steps: steps([[1, "Run org/deploy@v1", "skipped", "not run"]]), differences: [] }).verdict, "inconclusive");
  assert.equal(judge(ci, { steps: steps([[1, "Build", "run", "passed"], [2, "Test", "run", "skipped by its condition"]]), differences: [] }).verdict, "inconclusive");
  assert.equal(judge({ failedStep: null, log: null }, { steps: steps([[1, "Build", "run", "passed"]]), differences: [] }).verdict, "inconclusive");
});

test("verdict without GitHub's log matches on the step alone and says so", () => {
  const out = judge({ failedStep: ci.failedStep, log: null }, { steps: steps([[2, "Test", "run", "failed", "boom"]]), differences: [] });
  assert.equal(out.verdict, "reproduced");
  assert.match(out.reasons[0], /only the step and not the error text was compared/);
});

test("a real local run: the demo job's failure reproduces at the same step with the same errors", async () => {
  const { dir, sha } = repo();
  const r = record(sha);
  const local = await execute(plan(r.workflow, { jobName: "test (22)" }), { runner: "host", record: r, repoPath: dir, timeoutMs: 60000 });
  assert.deepEqual(local.steps.map((s) => s.outcome), ["passed", "not run", "passed", "failed", "not run"]);
  const out = judge({ failedStep: failedStep(pick(r)), log: r.log }, local);
  assert.equal(out.verdict, "reproduced");
  assert.match(out.summary, /same errors: step 4 \(Test\)/);
  assert.match(out.differences[0], /straight on this machine/);
});

test("a real local run of fixed code passes, and the verdict is 'not reproduced'", async () => {
  const { dir, sha } = repo((d) => writeFileSync(join(d, "src", "discount.js"), readFileSync(join(d, "src", "discount.js"), "utf8").replace("quantity > 10", "quantity >= 10")));
  const r = record(sha);
  const local = await execute(plan(r.workflow, { jobName: "test (22)" }), { runner: "host", record: r, repoPath: dir, timeoutMs: 60000 });
  assert.equal(judge({ failedStep: failedStep(pick(r)), log: r.log }, local).verdict, "not reproduced");
});

test("steps share state the way Actions does: GITHUB_ENV, GITHUB_PATH, outputs, env, conditions, continue-on-error, timeouts", async () => {
  const { dir, sha } = repo((d) => writeFileSync(join(d, "wf.yml"), ""));
  const source = `env:\n  GREETING: hello\njobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - id: one\n        run: |\n          echo "NAME=world" >> "$GITHUB_ENV"\n          echo "answer=42" >> "$GITHUB_OUTPUT"\n          mkdir -p tools && printf '#!/bin/sh\\necho from-tool\\n' > tools/mytool && chmod +x tools/mytool\n          echo "$PWD/tools" >> "$GITHUB_PATH"\n      - name: uses them\n        env:\n          LOCAL: \${{ steps.one.outputs.answer }}\n        run: test "$GREETING $NAME $LOCAL" = "hello world 42" && mytool && test -f package.json\n      - name: allowed to fail\n        continue-on-error: true\n        run: exit 3\n      - name: skipped\n        if: matrix.none == 'x'\n        run: exit 9\n      - name: in a folder\n        working-directory: src\n        run: test -f discount.js\n      - name: too slow\n        run: sleep 30\n      - name: after\n        run: echo never\n      - name: cleanup\n        if: always()\n        run: echo cleaning\n`;
  const r = { ...record(sha), workflow: source };
  const local = await execute(plan(source, { jobName: "j" }), { runner: "host", record: r, repoPath: dir, timeoutMs: 1500 });
  assert.deepEqual(local.steps.map((s) => [s.name, s.outcome]), [["Run actions/checkout@v4", "passed"], ["Run echo \"NAME=world\" >> \"$GITHUB_ENV\"", "passed"], ["uses them", "passed"], ["allowed to fail", "failed, allowed to continue"], ["skipped", "skipped by its condition"], ["in a folder", "passed"], ["too slow", "failed"], ["after", "not reached"], ["cleanup", "passed"]]);
  assert.match(local.steps[2].output, /from-tool/);
  assert.equal(local.steps[6].note, "stopped after 2s");
});

test("a commit that is not in the local clone is refused with the command that fixes it", async () => {
  const { dir } = repo();
  const r = record("b".repeat(40));
  await assert.rejects(execute(plan(r.workflow, { jobName: "test (22)" }), { runner: "host", record: r, repoPath: dir }), /The commit bbbbbbb is not in .*Fetch it there first \(git fetch origin b{40}\)/);
});

test("the container runner starts one container, runs each step inside it with the step's environment, and removes it", async () => {
  // a stand-in for the docker command that records how it was called and runs "exec" on this machine
  const dir = mkdtempSync(join(tmpdir(), "rewindci-docker-")), calls = join(dir, "calls.txt"), fake = join(dir, "docker");
  writeFileSync(fake, `#!/usr/bin/env node\nconst fs=require("fs"),cp=require("child_process");const a=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify(a)+"\\n");\nif(a[0]==="version"){console.log("fake");process.exit(0)}\nif(a[0]==="run"){const v=a[a.indexOf("-v",a.indexOf("-v")+1)+1];fs.writeFileSync(${JSON.stringify(join(dir, "home"))},v.split(":")[0]);console.log("id");process.exit(0)}\nif(a[0]==="exec"){const home=fs.readFileSync(${JSON.stringify(join(dir, "home"))},"utf8");const env={PATH:process.env.PATH};let i=1,cwd;while(a[i].startsWith("-")){if(a[i]==="-w")cwd=a[i+1];else{const [k,...r]=a[i+1].split("=");env[k]=r.join("=")}i+=2}\nconst map=(s)=>s.split("/github/rewind").join(home).split("/github/workspace").join(home+"/workspace");for(const k in env)env[k]=map(env[k]);const r=cp.spawnSync("bash",["-c",map(a[i+3])],{cwd:map(cwd),env,stdio:"inherit"});process.exit(r.status)}\nprocess.exit(0)\n`);
  chmodSync(fake, 0o755);
  const { dir: source, sha } = repo();
  const r = record(sha);
  const local = await execute(plan(r.workflow, { jobName: "test (22)" }), { runner: "docker", docker: fake, record: r, repoPath: source, network: false, timeoutMs: 60000 });
  const made = readFileSync(calls, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const run = made.find((c) => c[0] === "run");
  assert.ok(run.includes("node:22-bookworm") && run.join(" ").includes("--network none") && run.join(" ").includes(":/github/workspace"));
  const execs = made.filter((c) => c[0] === "exec");
  assert.equal(execs.length, 2, "Lint and Test");
  assert.ok(execs[1].includes("GITHUB_SHA=" + sha) && execs[1].includes("CI=true") && execs[1][execs[1].indexOf("-w") + 1] === "/github/workspace");
  assert.equal(made.at(-1)[0], "rm");
  assert.deepEqual(local.steps.map((s) => s.outcome), ["passed", "provided by the image", "passed", "failed", "not run"]);
  assert.equal(judge({ failedStep: failedStep(pick(r)), log: r.log }, local).verdict, "reproduced");
  assert.match(local.differences[0], /the image is node:22-bookworm/);
});

test("without Docker the container runner stops with a way forward", async () => {
  const r = record("c".repeat(40));
  await assert.rejects(execute(plan(r.workflow, { jobName: "test (22)" }), { runner: "docker", docker: join(tmpdir(), "no-such-docker"), record: r }), /Docker is not running or not installed[\s\S]*--runner host/);
});

test("command line: the demo reproduces, --plan runs nothing, --json is complete, bad input exits 2", () => {
  const run = (...args) => spawnSync(process.execPath, [bin, ...args], { encoding: "utf8" });
  const shown = run("demo", "--runner", "host");
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /made-up run[\s\S]*On GitHub: failure at step 4, Test[\s\S]*Verdict: REPRODUCED/);
  const planned = run("demo", "--runner", "host", "--plan");
  assert.match(planned.stdout, /4\. Test {2}\[will run\]/);
  assert.doesNotMatch(planned.stdout, /Verdict/);
  const json = JSON.parse(run("demo", "--runner", "host", "--json").stdout);
  assert.deepEqual([json.verdict, json.github.failedStep.name, json.failedLocally.number, json.steps.length], ["reproduced", "Test", 4, 5]);
  const bad = run("https://example.com/not-a-run");
  assert.deepEqual([bad.status, bad.stdout], [2, ""]);
  assert.match(bad.stderr, /not a GitHub Actions run address/);
  assert.equal(run("--runner", "moon").status, 2);
});

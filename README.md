# rewindci

Rewind a failed GitHub Actions job onto your machine: rebuild it in a local container from the run address and get an honest verdict on whether it reproduced.

```
$ rewindci demo
This is a made-up run that ships with rewindci, not a real one from GitHub.

Job: test (22)  (example/basket, commit ddf4c16, .github/workflows/ci.yml)
On GitHub: failure at step 4, Test
Locally: straight on this machine, no container

   1. passed                 Run actions/checkout@v4  (0.1s)  [commit ddf4c16 from the local clone]
   2. not run                Run actions/setup-node@v4  [this machine's own version is used]
   3. passed                 Lint
   4. failed                 Test  (0.2s)
   5. not run                Run actions/upload-artifact@v4  [does not affect whether the job passes]

Verdict: REPRODUCED
The same step failed locally with the same errors: step 4 (Test).
  - 8 of 8 distinctive error lines from GitHub's log appear in the local output.
  - Exit code: GitHub 1, local 1.
  - Shared error line: not ok # - the tenth item earns ten percent off

How the local run differed from GitHub's:
  - the steps ran straight on this machine, not in a container, so they used this machine's tools and versions, not GitHub's
```

That is real output from `rewindci demo` on a machine with no Docker, shortened by the step's own output. With Docker running, the demo uses a `node:22-bookworm` container instead.

## Why

"It failed in CI" starts a guessing game: push a change, wait, read the log, repeat. rewindci turns the run address into a local rebuild of that one job at that one commit, and then tells you which of four things happened, with its reasons:

| Verdict | Meaning | Exit code |
| - | - | - |
| reproduced | The same step failed locally, with the same error lines. Debug it here. | 0 |
| not reproduced | The step that failed on GitHub passed locally. Either the local run left something out, or the failure varies between runs. It says which. | 1 |
| failed differently | It failed locally at another step, or at the same step with different errors. Usually the local setup is missing something. | 3 |
| inconclusive | The failed step is an action rewindci doesn't run, or was never reached. | 4 |

Every verdict comes with the full list of ways the local run differed from GitHub's. A local pass is never reported as proof that the code is fine.

## Use

```
npx -y github:velutinous/rewindci https://github.com/you/repo/actions/runs/123456789/job/987654321
```

| Option | Effect |
| - | - |
| `--repo <folder>` | Take the commit from your local clone instead of fetching it from GitHub. |
| `--job <name>` | Which job, when more than one failed. |
| `--plan` | Show the steps and the differences, and run nothing. |
| `--image <image>` | Use this container image. |
| `--runner host` | Run the steps straight on this machine, without a container. Less faithful, and the job's commands run as you. |
| `--no-network` | Give the container no network. |
| `--timeout <secs>` | Stop a step after this long. Default 900. |
| `--keep` | Keep the working folder so you can look around. |
| `--json` | Print the whole result as JSON. |

**GitHub access.** Set `GITHUB_TOKEN`, or sign in with the `gh` command. The token needs to read the repository's Actions data. It is sent only to `api.github.com` and, when fetching the commit, to `github.com`, in a request header. It is not written to disk, printed, or passed into the container.

## With Claude Code

```
/plugin marketplace add velutinous/claude-plugins
/plugin install rewindci@velutinous
```

Paste a failed run's address and ask Claude to fix it, or run `/rewindci:rewind <address>`. The skill makes Claude rebuild the job before touching code, act on the verdict, and never call a fix verified unless the rebuilt step failed before it and passes after.

## How it works

1. **Reads the record.** The run, its jobs, the workflow file at the run's commit, and the failed job's log, from GitHub's REST API.
2. **Finds the job.** The failed job's name, such as `test (ubuntu-latest, 22)`, is matched back to its job and matrix values in the workflow file.
3. **Plans.** `run:` steps are kept. `actions/checkout` becomes a checkout of the exact commit. A toolchain action (`setup-node`, `setup-python`, `setup-go`, `setup-java`, `setup-ruby`) picks the container image, such as `node:22-bookworm`. Caching and artifact uploads are left out as harmless. Any other action is left out and listed as a difference.
4. **Runs.** One container, each step executed in it in order, with the workflow's `env`, `working-directory`, `if:` conditions, `continue-on-error`, and the `GITHUB_ENV`, `GITHUB_PATH` and `GITHUB_OUTPUT` files that pass state between steps.
5. **Judges.** It takes the failing step's part of GitHub's log, pulls out the lines that look like errors, and removes what legitimately differs: timestamps, colours, checkout paths, timings and numbers. The verdict depends on which step failed locally and how many of those lines appear in its output.

## What it does not do

- **It is not GitHub's runner.** The container is a stock image, not `ubuntu-latest`, so preinstalled tools differ. This is always the first item in the differences list.
- **Actions other than the ones above are not run.** Composite and JavaScript actions, reusable workflows, and `services:` containers are not rebuilt. Each is listed when it applies.
- **Secrets are empty.** A step that needs one will fail differently, and the verdict says so.
- **Expressions.** `${{ }}` is filled from `matrix`, `env`, `github`, `runner` and step outputs. Functions such as `hashFiles()` and `fromJSON()` are left empty and listed. A matrix built at run time can't be rebuilt.
- **Linux jobs only.** Windows and macOS jobs are refused.
- **It runs the workflow's commands.** Use it on repositories you trust. In a container they are confined to the container and the checked-out copy; with `--runner host` they run as you.
- **The YAML reader is small.** It covers what workflow files normally use and refuses anchors, aliases and tags instead of misreading them.

## How this was checked

- 26 tests. They cover the YAML reader, expressions and conditions, matrix matching, the plan, GitHub's API against a stand-in server, every verdict, and real local runs of the demo job (failing, then with the bug fixed) using `--runner host`.
- The container runner is tested against a stand-in for the `docker` command that records how it was called. **It has not been run against a real Docker daemon**: the machine that built this had none.
- The planner and the log reader were checked by hand against the record of one real failed run fetched from GitHub. A full rebuild of a real job from a live address has not been done.

## Develop

```
npm test
```

## Licence

MIT

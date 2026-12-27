const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const script = path.join(__dirname, "omp-stable.cjs");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-stable-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: os.devNull,
    GITHUB_SERVER_URL: pathToFileURL(root).href,
    GITHUB_REPOSITORY: "owner/fork",
    RUNNER_TEMP: root,
    GITHUB_STEP_SUMMARY: path.join(root, "summary"),
    GITHUB_OUTPUT: path.join(root, "outputs"),
    MODE: "sync",
  };
  delete env.OMP_FORK_RELEASES;
  const run = (cwd, cmd, args, extra) =>
    execFileSync(cmd, args, {
      cwd,
      encoding: "utf8",
      env: { ...env, ...extra },
      stdio: "pipe",
    }).trim();
  const git = (...args) => run(root, "git", args);
  let stepIndex = 0;
  function step(name, args, extra) {
    const cwd = path.join(root, name);
    fs.mkdirSync(cwd, { recursive: true });
    return run(cwd, process.execPath, [script, ...args], extra);
  }
  function outputs() {
    const lines = fs.readFileSync(env.GITHUB_OUTPUT, "utf8").split("\n").filter(Boolean);
    return Object.fromEntries(lines.map((line) => line.split("=", 2)));
  }
  function prepare({
    published = "omp-v19.8.14",
    upstream = "v19.8.15",
    mode = "sync",
    extra = {},
  } = {}) {
    fs.writeFileSync(env.GITHUB_OUTPUT, "");
    fs.writeFileSync(env.GITHUB_STEP_SUMMARY, "");
    step(`plan-${String(++stepIndex)}`, ["prepare", published, upstream], { MODE: mode, ...extra });
    return outputs();
  }
  const write = (file, contents) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), contents);
  };
  git("init", "-qb", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  write("packages/utils/package.json", '{\n  "version": "19.8.14"\n}\n');
  write(".github/workflows/ci.yml", "old\n");
  write("shared", "base\n");
  git("add", ".");
  git("commit", "-qm", "base");
  git("switch", "-qc", "stable");
  write("predict-prompt", "fork\n");
  write("shared", "fork\n");
  write(".github/workflows/omp-macos.yml", "fork workflow\n");
  git("add", ".");
  git("commit", "-qm", "fork changes");
  const fork = "owner/fork.git";
  fs.mkdirSync(path.join(root, "owner"), { recursive: true });
  git("clone", "-q", "--bare", ".", fork);
  git("switch", "-q", "main");
  write("packages/utils/package.json", '{\n  "version": "19.8.15"\n}\n');
  write("feature", "upstream\n");
  write(".github/workflows/ci.yml", "upstream\n");
  write(".github/workflows/upstream-new.yml", "upstream workflow\n");
  git("add", ".");
  git("commit", "-qm", "upstream 19.8.15");
  git("tag", "v19.8.15");
  write("packages/utils/package.json", '{\n  "version": "19.8.16"\n}\n');
  write("shared", "upstream\n");
  git("commit", "-qam", "upstream 19.8.16");
  git("tag", "v19.8.16");
  fs.mkdirSync(path.join(root, "can1357"), { recursive: true });
  git("clone", "-q", "--bare", ".", "can1357/oh-my-pi.git");
  const remote = (...args) => git("-C", fork, ...args);
  const restoreEnv = (plan) => ({
    BRANCH: plan.branch,
    BASE: plan.base,
    UPSTREAM: plan.upstream,
    SHA: plan.sha,
    VERSION: plan.version,
  });
  const pushEnv = (plan) => ({
    BRANCH: plan.branch,
    BASE: plan.base,
    PUBLISHED: plan.published,
    SHA: plan.sha,
  });
  return { root, env, git, remote, step, prepare, restoreEnv, pushEnv };
}

test("only a newer stable version can start a build, even across a numeric boundary", (t) => {
  const { prepare, step } = fixture(t);
  assert.deepEqual(prepare({ published: "omp-v19.8.15", upstream: "v19.8.15" }), {});
  assert.deepEqual(prepare({ published: "omp-v19.8.15", upstream: "v19.8.14" }), {});
  assert.throws(() => prepare({ upstream: "v19.8.15-canary.1" }), /Expected a published stable release/);
  assert.match(step("descending", ["prepare", "omp-v19.8.15", "v19.8.14"]), /No update/);
  const plan = prepare({ published: "omp-v19.8.9", upstream: "v19.8.15" });
  assert.equal(plan.version, "19.8.15");
  assert.equal(plan.tag, "omp-v19.8.15");
  assert.equal(plan.published, "19.8.9");
  assert.equal(plan.overwrite, "false");
});

test("first sync from no fork release starts a build", (t) => {
  const { prepare } = fixture(t);
  const plan = prepare({ published: "", upstream: "v19.8.15" });
  assert.equal(plan.published, "0.0.0");
  assert.equal(plan.version, "19.8.15");
  assert.equal(plan.tag, "omp-v19.8.15");
  assert.equal(plan.overwrite, "false");
});

test("conflicts identify the affected file and leave stable untouched", (t) => {
  const { prepare, remote, env } = fixture(t);
  const before = remote("rev-parse", "stable");
  assert.throws(() => prepare({ published: "omp-v19.8.15", upstream: "v19.8.16" }));
  assert.match(fs.readFileSync(env.GITHUB_STEP_SUMMARY, "utf8"), /Merge conflicts[\s\S]*shared/);
  assert.equal(remote("rev-parse", "stable"), before);
  assert.equal(fs.readFileSync(env.GITHUB_OUTPUT, "utf8"), "");
});

test("build and publish restore the tested merge, keeping fork files and workflows", (t) => {
  const { root, prepare, remote, git, step, restoreEnv, pushEnv } = fixture(t);
  const old = remote("rev-parse", "stable");
  assert.deepEqual(prepare({ mode: "check" }), {});
  const plan = prepare();
  assert.equal(plan.branch, "stable");
  assert.equal(plan.base, old);
  assert.equal(plan.version, "19.8.15");
  assert.equal(plan.tag, "omp-v19.8.15");

  step("build", ["restore"], restoreEnv(plan));
  assert.equal(git("-C", path.join(root, "build", "source"), "rev-parse", "HEAD"), plan.sha);
  assert.equal(remote("rev-parse", "stable"), old);

  step("publish", ["restore"], restoreEnv(plan));
  assert.throws(() => step("publish", ["push", "omp-v19.8.16"], pushEnv(plan)), /Latest release changed/);
  assert.equal(remote("rev-parse", "stable"), old);
  step("publish", ["push", "omp-v19.8.14"], pushEnv(plan));
  assert.equal(remote("rev-parse", "stable"), plan.sha);
  assert.equal(remote("rev-parse", "stable^2"), git("rev-parse", "v19.8.15"));
  assert.equal(remote("show", "stable:predict-prompt"), "fork");
  assert.equal(remote("show", "stable:feature"), "upstream");
  assert.equal(remote("show", "stable:shared"), "fork");
  assert.equal(remote("show", "stable:.github/workflows/ci.yml"), "old");
  assert.equal(remote("show", "stable:.github/workflows/omp-macos.yml"), "fork workflow");
  assert.throws(() => remote("cat-file", "-e", "stable:.github/workflows/upstream-new.yml"));
  assert.equal(JSON.parse(remote("show", "stable:packages/utils/package.json")).version, "19.8.15");
  assert.throws(() => step("stale", ["restore"], restoreEnv(plan)), /Release source moved/);
  assert.match(step("retry", ["prepare", "omp-v19.8.14", "v19.8.15"]), new RegExp(`Candidate: ${plan.sha}`));
});

test("republish mode rebuilds stable without merging or advancing it", (t) => {
  const { env, remote, git, step } = fixture(t);
  const stableBefore = remote("rev-parse", "stable");
  fs.writeFileSync(env.GITHUB_OUTPUT, "");
  step("republish", ["prepare", "omp-v19.8.15", ""], {
    MODE: "republish",
    GITHUB_REF_NAME: "stable",
    GITHUB_SHA: stableBefore,
  });
  const lines = fs.readFileSync(env.GITHUB_OUTPUT, "utf8").split("\n").filter(Boolean);
  const out = Object.fromEntries(lines.map((line) => line.split("=", 2)));
  assert.equal(out.branch, "stable");
  assert.equal(out.base, stableBefore);
  assert.equal(out.sha, stableBefore);
  assert.equal(out.version, "19.8.14");
  assert.equal(out.tag, "omp-v19.8.14");
  assert.equal(out.overwrite, "true");
  assert.equal(remote("rev-parse", "stable"), stableBefore);
  assert.throws(
    () =>
      step("republish-main", ["prepare", "omp-v19.8.15", ""], {
        MODE: "republish",
        GITHUB_REF_NAME: "main",
        GITHUB_SHA: git("rev-parse", "main"),
      }),
    /Republish mode is allowed only on stable/,
  );
});

test("current mode builds stable only when its version is newer than published", (t) => {
  const { env, remote, step } = fixture(t);
  const stable = remote("rev-parse", "stable");
  const extra = { GITHUB_REF_NAME: "stable", GITHUB_SHA: stable };
  fs.writeFileSync(env.GITHUB_OUTPUT, "");
  step("current-same", ["prepare", "omp-v19.8.14", ""], { ...extra, MODE: "current" });
  assert.equal(fs.readFileSync(env.GITHUB_OUTPUT, "utf8"), "");
  fs.writeFileSync(env.GITHUB_OUTPUT, "");
  step("current-newer", ["prepare", "omp-v19.8.13", ""], { ...extra, MODE: "current" });
  const lines = fs.readFileSync(env.GITHUB_OUTPUT, "utf8").split("\n").filter(Boolean);
  const out = Object.fromEntries(lines.map((line) => line.split("=", 2)));
  assert.equal(out.branch, "stable");
  assert.equal(out.base, stable);
  assert.equal(out.sha, stable);
  assert.equal(out.version, "19.8.14");
  assert.equal(out.tag, "omp-v19.8.14");
  assert.throws(
    () =>
      step("current-main", ["prepare", "omp-v19.8.13", ""], {
        GITHUB_REF_NAME: "main",
        GITHUB_SHA: remote("rev-parse", "main"),
        MODE: "current",
      }),
    /Current mode is allowed only on stable/,
  );
});

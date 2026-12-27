const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const official = "can1357/oh-my-pi";
const { GITHUB_REPOSITORY: repo, GITHUB_SERVER_URL: server, RUNNER_TEMP: temp } = process.env;
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trimEnd();
const summary = (message) => {
  console.log(message);
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${message}\n`);
};

/** Canonical release version: the compiled binary reads `VERSION` from this package. */
const RELEASE_VERSION_FILE = "packages/utils/package.json";

function stableVersion(tag, fork) {
  if (fork && !tag) return "0.0.0";
  const pattern = fork ? /^omp-v(\d+\.\d+\.\d+)$/ : /^v(\d+\.\d+\.\d+)$/;
  const version = pattern.exec(tag ?? "")?.[1];
  if (!version) throw new Error(`Expected a published stable release, got ${tag}`);
  return version;
}

function releaseVersion() {
  const version = JSON.parse(fs.readFileSync(RELEASE_VERSION_FILE, "utf8")).version;
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Invalid release version in ${RELEASE_VERSION_FILE}: ${version}`);
  return version;
}

function checkout(branch, tag) {
  git("init", "-q", "source");
  process.chdir("source");
  git("remote", "add", "origin", `${server}/${repo}.git`);
  git("fetch", "-q", "--no-tags", "--filter=blob:none", "origin", `refs/heads/${branch}`);
  const base = git("rev-parse", "FETCH_HEAD");
  git("checkout", "-q", "--detach", base);
  if (!tag) return { base };
  git("remote", "add", "upstream", `${server}/${official}.git`);
  git("fetch", "-q", "--no-tags", "--filter=blob:none", "upstream", `refs/tags/${tag}`);
  return { base, upstream: git("rev-parse", "FETCH_HEAD^{commit}") };
}

function mergeStable(upstream, version) {
  git("config", "user.name", "github-actions[bot]");
  git("config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com");
  try {
    git("merge", "--no-ff", "--no-commit", upstream);
  } catch (error) {
    const paths = git("diff", "--name-only", "--diff-filter=U");
    if (paths)
      summary(
        `### Merge conflicts for v${version}\n\n\`\`\`\n${paths}\n\`\`\`\n\nResolve on stable and rerun. Nothing was pushed.`,
      );
    throw error;
  }
  // Only a maintainer can change the fork's workflows. GITHUB_TOKEN cannot push them.
  git("restore", "--source=HEAD", "--staged", "--worktree", "--", ".github/workflows");
  const merged = releaseVersion();
  if (merged !== version) throw new Error(`Merged ${RELEASE_VERSION_FILE} is version ${merged}, expected ${version}`);
  if (fs.existsSync(".git/MERGE_HEAD") || git("diff", "--cached", "--name-only")) {
    git("commit", "-qm", `chore(sync): 同步 Oh My Pi 稳定版 v${version}`);
  }
}

function prepare([publishedTag, upstreamTag]) {
  const mode = process.env.MODE || "sync";
  const republish = mode === "republish";
  const manual = mode === "current" || republish;
  const branch = manual ? process.env.GITHUB_REF_NAME : "stable";
  if (manual && branch !== "stable") {
    throw new Error(`${republish ? "Republish" : "Current"} mode is allowed only on stable`);
  }
  const published = stableVersion(publishedTag, true);
  if (republish) {
    const { base } = checkout(branch, "");
    if (base !== process.env.GITHUB_SHA) throw new Error("Dispatch branch moved");
    const version = releaseVersion();
    const tag = `omp-v${version}`;
    summary(`### ${tag} (republish)\n\n${branch} base: ${base}\n\nCandidate: ${base}`);
    fs.appendFileSync(
      process.env.GITHUB_OUTPUT,
      `branch=${branch}\nbase=${base}\nupstream=\nsha=${base}\nversion=${version}\ntag=${tag}\npublished=${published}\noverwrite=true\n`,
    );
    return;
  }
  if (manual) {
    const { base } = checkout(branch, "");
    if (base !== process.env.GITHUB_SHA) throw new Error("Dispatch branch moved");
    const version = releaseVersion();
    if (version.localeCompare(published, "en", { numeric: true }) <= 0) {
      summary(`No update. Requested ${version}, published ${published}.`);
      return;
    }
    const tag = `omp-v${version}`;
    if (git("ls-remote", "--refs", "origin", `refs/tags/${tag}`)) {
      throw new Error(`${tag} already exists. Check the release before retrying.`);
    }
    summary(`### ${tag}\n\n${branch} base: ${base}\n\nUpstream: manual\n\nCandidate: ${base}`);
    fs.appendFileSync(
      process.env.GITHUB_OUTPUT,
      `branch=${branch}\nbase=${base}\nupstream=\nsha=${base}\nversion=${version}\ntag=${tag}\npublished=${published}\noverwrite=false\n`,
    );
    return;
  }
  const version = stableVersion(upstreamTag, false);
  if (version.localeCompare(published, "en", { numeric: true }) <= 0) {
    summary(`No update. Requested ${version}, published ${published}.`);
    return;
  }
  const { base, upstream } = checkout(branch, `v${version}`);
  const current = releaseVersion();
  if (current.localeCompare(version, "en", { numeric: true }) > 0) {
    throw new Error(`Refusing to downgrade ${branch} from ${current} to ${version}`);
  }
  const tag = `omp-v${version}`;
  if (git("ls-remote", "--refs", "origin", `refs/tags/${tag}`)) {
    throw new Error(`${tag} already exists. Check the release before retrying.`);
  }
  if (upstream) mergeStable(upstream, version);
  const sha = git("rev-parse", "HEAD");
  summary(`### ${tag}\n\n${branch} base: ${base}\n\nUpstream: ${upstream}\n\nCandidate: ${sha}`);
  if (mode === "check") return;
  if (sha !== base) {
    git("bundle", "create", path.join(temp, "candidate.bundle"), "HEAD", `^${base}`, `^${upstream}`);
  }
  fs.appendFileSync(
    process.env.GITHUB_OUTPUT,
    `branch=${branch}\nbase=${base}\nupstream=${upstream}\nsha=${sha}\nversion=${version}\ntag=${tag}\npublished=${published}\noverwrite=false\n`,
  );
}

function restore() {
  const { BRANCH, BASE, UPSTREAM, SHA, VERSION } = process.env;
  const { base, upstream } = checkout(BRANCH, UPSTREAM ? `v${VERSION}` : "");
  if (base !== BASE || (upstream ?? "") !== UPSTREAM) {
    throw new Error("Release source moved. Rerun sync.");
  }
  if (SHA !== base) {
    git("fetch", "-q", "--no-tags", path.join(temp, "candidate.bundle"), "HEAD");
    if (git("rev-parse", "FETCH_HEAD") !== SHA) throw new Error("Candidate mismatch");
    git("checkout", "-q", "--detach", SHA);
  }
}

function push([latestTag]) {
  const { SHA, BASE, PUBLISHED, BRANCH } = process.env;
  if (stableVersion(latestTag, true) !== PUBLISHED) throw new Error("Latest release changed");
  process.chdir("source");
  if (git("rev-parse", "HEAD") !== SHA) throw new Error("Unexpected release commit");
  if (SHA !== BASE) {
    if (BRANCH !== "stable") throw new Error("Only stable may be advanced");
    git("merge-base", "--is-ancestor", BASE, SHA);
    git("push", "origin", "HEAD:refs/heads/stable");
  }
}

if (require.main === module) {
  const [command, ...args] = process.argv.slice(2);
  ({ prepare, restore, push })[command](args);
}

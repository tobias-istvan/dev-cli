/** Short task ids for issues, and finding a task from any reference to it. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { findTask, issueTaskIds, parseIssueRef, taskId, type IssueContext } from "../src/core/tasks.ts";
import { slugify } from "../src/core/worktree.ts";

const CLI = path.join(import.meta.dirname, "..", "src", "cli.ts");
const TRACKER = path.join(import.meta.dirname, "fixtures", "tracker-plugin.ts");

let base: string;
let origin: string;

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

before(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "dev-task-ids-")));
  const seed = path.join(base, "seed");
  mkdirSync(seed, { recursive: true });
  git(seed, "init", "--quiet", "--initial-branch=main");
  git(seed, "config", "user.email", "t@example.test");
  git(seed, "config", "user.name", "T");
  writeFileSync(path.join(seed, "README.md"), "code\n");
  git(seed, "add", ".");
  git(seed, "commit", "--quiet", "-m", "start");
  origin = path.join(base, "origin.git");
  git(base, "clone", "--quiet", "--bare", seed, origin);
});

after(() => rmSync(base, { recursive: true, force: true }));

function dev(cwd: string, args: string[]) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, XDG_CONFIG_HOME: path.join(base, "config"), DEV_EXTRA_PLUGINS: TRACKER, DEV_TRACKER_TOKEN: "good" },
    timeout: 60_000,
  });
  return { code: result.status, out: result.stdout, err: result.stderr };
}

/** A workspace for acme/web whose services name items like GitHub does: owner/name#N. */
function tracker(services: string[] = ["issues"], scope = ""): string {
  const root = realpathSync(mkdtempSync(path.join(base, "ws-")));
  const init = dev(root, ["init", "--versioning", "tracker:code", "--repo", "acme/web", "--clone-url", origin, "--service", ...services]);
  assert.equal(init.code, 0, init.err);
  if (scope) writeFileSync(path.join(root, "dev.yaml"), readFileSync(path.join(root, "dev.yaml"), "utf8").replace("  - service: tracker:issues\n", `  - service: tracker:issues\n${scope}`));
  mkdirSync(path.join(root, "board"), { recursive: true });
  writeFileSync(path.join(root, "board", "16.md"), "# Item\n");
  return root;
}

const context: IssueContext = { own: "acme/web", scope: ["acme/web", "acme/api"], services: ["issues", "board"] };

test("an issue in the workspace's repository is its number, from any service", () => {
  for (const services of [["issues"], ["board"]]) {
    const root = tracker(services);
    const started = dev(root, ["task", "start", "acme/web#16"]);
    assert.equal(started.code, 0, started.err);
    assert.equal(git(path.join(root, "worktrees", "16"), "rev-parse", "--abbrev-ref", "HEAD"), "feature/16-resolve-every-path-through");
    assert.match(readFileSync(path.join(root, "tasks", "16", "brief.md"), "utf8"), /^---\nid: "16"\n[\s\S]*\nissue: "acme\/web#16"\n---/);
    assert.match(started.out, /Worktree: worktrees\/16 on feature\/16-resolve-every-path-through/);
  }
});

test("an issue in another repository in scope is <repo>-<N>, with the owner on a name clash", () => {
  const root = tracker(["issues"], "    scope:\n      repos: [acme/api, other/api]\n");
  assert.equal(dev(root, ["task", "start", "acme/api#42"]).code, 0);
  assert.ok(existsSync(path.join(root, "worktrees", "acme-api-42")), "two repositories in scope are named api");
  assert.equal(dev(root, ["task", "start", "other/api#7"]).code, 0);
  assert.ok(existsSync(path.join(root, "worktrees", "other-api-7")));

  const alone = tracker(["issues"], "    scope:\n      repos: [acme/api]\n");
  assert.equal(dev(alone, ["task", "start", "acme/api#42"]).code, 0);
  assert.ok(existsSync(path.join(alone, "worktrees", "api-42")));
  assert.equal(git(path.join(alone, "worktrees", "api-42"), "rev-parse", "--abbrev-ref", "HEAD"), "feature/api-42-resolve-every-path-through");
});

test("the same issue resumes its task whichever service names it", () => {
  const root = tracker(["issues"]);
  assert.equal(dev(root, ["task", "start", "acme/web#16"]).code, 0);
  writeFileSync(path.join(root, "dev.yaml"), readFileSync(path.join(root, "dev.yaml"), "utf8").replace("  - service: tracker:issues\n", "  - service: tracker:board\n"));
  const again = dev(root, ["task", "start", "acme/web#16"]);
  assert.equal(again.code, 0, again.err);
  assert.match(again.out, /already there and left as it was/);
  assert.deepEqual(readdirSync(path.join(root, "worktrees")), ["16"]);
  assert.deepEqual(readdirSync(path.join(root, "tasks")), ["16"]);
});

test("a short id taken by something else falls back to the prefixed one, and says so", () => {
  const root = tracker();
  mkdirSync(path.join(root, "tasks", "16"), { recursive: true });
  writeFileSync(path.join(root, "tasks", "16", "brief.md"), "a task named 16, with no issue\n");

  const started = dev(root, ["task", "start", "acme/web#16"]);
  assert.equal(started.code, 0, started.err);
  assert.match(started.err, /Task id 16 is already used by something else, so this task is web-16\./);
  assert.ok(existsSync(path.join(root, "worktrees", "web-16")));
  assert.ok(!existsSync(path.join(root, "worktrees", "16")));
  assert.equal(readFileSync(path.join(root, "tasks", "16", "brief.md"), "utf8"), "a task named 16, with no issue\n");

  const again = dev(root, ["task", "start", "#16"]);
  assert.match(again.out, /Worktree: worktrees\/web-16 .*already there/, "found again by the issue its brief records");
  assert.doesNotMatch(again.err, /already used/);
  assert.match(dev(root, ["task", "status", "#16"]).out, /^web-16 on feature\/web-16-/);
});

test("every task command takes any reference to the task", () => {
  const root = tracker();
  assert.equal(dev(root, ["task", "start", "#16"]).code, 0);
  assert.ok(existsSync(path.join(root, "worktrees", "16")), "a bare number is an issue in the workspace's repository");
  for (const ref of ["16", "#16", "acme/web#16", "issues:acme/web#16", "https://tracker.test/acme/web/issues/16"]) {
    const status = dev(root, ["task", "status", ref]);
    assert.equal(status.code, 0, `${ref}: ${status.err}`);
    assert.match(status.out, /^16 on feature\/16-/, ref);
  }
  assert.match(dev(root, ["task", "status", "#17"]).err, /no worktree for #17/);
  const again = dev(root, ["task", "start", "https://tracker.test/acme/web/issues/16"]);
  assert.match(again.out, /Worktree: worktrees\/16 .*already there/);
  assert.deepEqual(readdirSync(path.join(root, "worktrees")), ["16"]);
});

test("a task started before short ids is found by its issue, and never renamed", () => {
  const root = tracker();
  const repo = path.join(root, "repository");
  for (const old of [taskId("issues:acme/web#16"), "acme-web-16"]) {
    const dir = path.join(root, "worktrees", old);
    git(repo, "worktree", "add", "--quiet", dir, "-b", `feature/${old}`, "main");
    mkdirSync(path.join(root, "tasks", old), { recursive: true });
    writeFileSync(path.join(root, "tasks", old, "brief.md"), "mine\n");

    assert.match(dev(root, ["task", "status", "#16"]).out, new RegExp(`^${old} on feature/${old}`));
    assert.match(dev(root, ["task", "status", "acme/web#16"]).out, new RegExp(`^${old} on `));
    const started = dev(root, ["task", "start", "#16"]);
    assert.equal(started.code, 0, started.err);
    assert.match(started.out, new RegExp(`Worktree: worktrees/${old} on feature/${old}, already there`));
    assert.deepEqual(readdirSync(path.join(root, "tasks")), [old], "no second task");
    assert.equal(readFileSync(path.join(root, "tasks", old, "brief.md"), "utf8"), "mine\n");

    git(repo, "worktree", "remove", "--force", dir);
    rmSync(path.join(root, "tasks", old), { recursive: true });
  }
});

test("references are parsed in every form, and ids are chosen from them", () => {
  const issue = { repo: "acme/web", number: 16 };
  for (const text of ["16", "#16", "acme/web#16", "https://github.com/acme/web/issues/16", "https://gitlab.example/acme/web/-/issues/16?x=1", "github-issues:acme/web#16"]) {
    assert.deepEqual(parseIssueRef(text, "acme/web"), issue, text);
  }
  assert.deepEqual(parseIssueRef("group/sub/project#7"), { repo: "group/sub/project", number: 7 });
  assert.deepEqual(parseIssueRef("https://gitlab.example/group/sub/project/-/issues/7"), { repo: "group/sub/project", number: 7 });
  assert.equal(parseIssueRef("16"), null, "no repository to look a bare number up in");
  for (const text of ["ABC-123", "Try the new layout", "draft-1a2b3c"]) assert.equal(parseIssueRef(text, "acme/web"), null, text);

  assert.deepEqual(issueTaskIds(issue, context), ["16", "web-16", "acme-web-16"]);
  assert.deepEqual(issueTaskIds({ repo: "acme/api", number: 42 }, context), ["api-42", "acme-api-42"]);
  assert.deepEqual(issueTaskIds({ repo: "other/api", number: 42 }, context), ["other-api-42"], "two repositories named api");
  assert.deepEqual(issueTaskIds({ repo: "acme/api", number: 42 }, { ...context, scope: ["acme/web", "other/api"] }), ["acme-api-42"]);
});

test("a task is found by its folder name, its issue, or the hashed name from before", () => {
  const root = realpathSync(mkdtempSync(path.join(base, "find-")));
  const hashed = taskId("issues:acme/web#16");
  for (const [id, issue] of [["16", 'issue: "acme/web#16"\n'], ["api-42", 'issue: "acme/api#42"\n'], [hashed, ""], ["ABC-123", ""]] as const) {
    mkdirSync(path.join(root, "tasks", id), { recursive: true });
    writeFileSync(path.join(root, "tasks", id, "brief.md"), `---\nid: "${id}"\n${issue}---\n`);
  }
  assert.equal(findTask(root, "16", context), "16");
  assert.equal(findTask(root, "#16", context), "16");
  assert.equal(findTask(root, "acme/web#16", context), "16");
  assert.equal(findTask(root, "https://github.com/acme/web/issues/16", context), "16");
  assert.equal(findTask(root, "acme/api#42", context), "api-42");
  assert.equal(findTask(root, "api-42", context), "api-42");
  assert.equal(findTask(root, "ABC-123", context), "ABC-123");
  assert.equal(findTask(root, hashed, context), hashed);
  assert.equal(findTask(root, "acme/web#17", context), null);
  assert.equal(findTask(root, "../etc", context), null);
  rmSync(path.join(root, "tasks", "16"), { recursive: true });
  assert.equal(findTask(root, "#16", context), hashed, "falls back to the id it had before short ids");
});

test("a branch label is at most 4 words and 40 characters, whole words, never ending on a dash", () => {
  assert.equal(slugify("Update advanced search promocode to search December"), "update-advanced-search-promocode");
  assert.equal(slugify("Resolve every path through a layout"), "resolve-every-path-through");
  assert.equal(slugify("Add dark mode!"), "add-dark-mode");
  assert.equal(slugify("[WEB] Fix the login button"), "fix-the-login-button");
  const long = slugify("Internationalization infrastructure documentation modernization");
  assert.equal(long, "internationalization-infrastructure", "the third word would pass 40 characters, so it's dropped whole");
  assert.ok(long.length <= 40 && !long.endsWith("-"));
  assert.equal(slugify(`${"a".repeat(41)} extra`), "work", "a first word over 40 characters is never cut");
  assert.equal(slugify("---"), "work");
  assert.equal(slugify("[WEB]"), "work");
  assert.equal(slugify(""), "work");
});

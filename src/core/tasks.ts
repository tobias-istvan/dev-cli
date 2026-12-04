import { createHash } from "node:crypto";
import { safePath } from "./files.ts";
import { createOnly } from "./files.ts";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { splitFrontMatter } from "./front-matter.ts";
import { DevError } from "./output.ts";
import type { ProjectConfig } from "./project-config.ts";

/**
 * Task notes in tasks/<id>/: the brief, the progress note, and later decisions and the
 * PR description. They're the person's and the agent's, so nothing ever overwrites or
 * removes them, unlike worktrees.
 */

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function taskDir(root: string, id: string): string {
  return safePath(root, `tasks/${id}`);
}

/** A task id from a reference or a name: kept as it is if it's already a safe folder name. */
export function taskId(text: string): string {
  const trimmed = text.trim();
  if (ID.test(trimmed)) return trimmed;
  const slug = trimmed.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
  if (!slug) throw new DevError(`"${text}" can't be used as a task name.`, "Use letters, digits, dots, hyphens or underscores.");
  return `${slug.slice(0, 51)}-${createHash("sha256").update(trimmed).digest("hex").slice(0, 12)}`;
}

/** The id the same reference got before ids carried a hash, so tasks started then are resumed, not duplicated. */
export function legacyTaskId(text: string): string | null {
  const trimmed = text.trim();
  if (ID.test(trimmed)) return trimmed;
  return trimmed.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) || null;
}

/** An issue in a repository, whichever service it came from: GitHub's owner/name#N or GitLab's group/project#N. */
export interface IssueRef {
  repo: string;
  number: number;
}

/** What it takes to name an issue's task: the workspace's repository, the others in scope, and the services that might have started it. */
export interface IssueContext {
  own?: string;
  scope: string[];
  services: string[];
}

const ISSUE_KEY = /^((?:[\w.-]+\/)+[\w.-]+)#(\d+)$/;
const ISSUE_URL = /^https?:\/\/[^/\s]+\/((?:[\w.-]+\/)*[\w.-]+?)\/issues\/(\d+)(?:[/?#].*)?$/;

/** The repositories a workspace works across: its own, and any a service's scope lists. */
export function reposInScope(config: ProjectConfig): string[] {
  const repos = config.versioning?.repo ? [config.versioning.repo] : [];
  for (const { scope } of config.services) {
    for (const list of [scope.repos, scope.projects]) {
      if (Array.isArray(list)) repos.push(...list.map(String).filter((repo) => repo.includes("/")));
    }
  }
  return [...new Set(repos)];
}

/**
 * An issue from any way of naming it: 16, #16 (in the workspace's repository), owner/repo#16,
 * the issue's URL, or any of them with a service prefix like github-issues:. Null for anything else.
 */
export function parseIssueRef(text: string, own?: string): IssueRef | null {
  const word = text.trim().replace(/^[a-z][a-z0-9-]*:(?!\/\/)/, "");
  const number = word.match(/^#?(\d+)$/);
  if (number) return own ? { repo: own, number: Number(number[1]) } : null;
  const found = word.match(ISSUE_KEY) ?? word.replace("/-/issues/", "/issues/").match(ISSUE_URL);
  return found ? { repo: found[1]!, number: Number(found[2]) } : null;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
const exists = (root: string, id: string) => ID.test(id) && (existsSync(safePath(root, `worktrees/${id}`)) || existsSync(taskDir(root, id)));

/**
 * The ids an issue's task can have, shortest first: its number in the workspace's own
 * repository, else <repo>-<N>, with the owner too when two repositories in scope share a
 * name. The later ones are for when an earlier one is taken.
 */
export function issueTaskIds(issue: IssueRef, context: IssueContext): string[] {
  const name = issue.repo.split("/").at(-1)!;
  const clash = [context.own, ...context.scope].some((other) => other !== undefined && !same(other, issue.repo) && same(other.split("/").at(-1)!, name));
  const ids = [
    ...(context.own && same(context.own, issue.repo) ? [String(issue.number)] : []),
    ...(clash ? [] : [`${slug(name)}-${issue.number}`]),
    `${slug(issue.repo)}-${issue.number}`,
  ];
  return [...new Set(ids)].filter((id) => ID.test(id));
}

/** The issue a task's brief says it was started from, as owner/repo#N. */
function briefIssue(root: string, id: string): string | null {
  try {
    const issue = splitFrontMatter(readFileSync(path.join(taskDir(root, id), "brief.md"), "utf8")).data?.issue;
    return typeof issue === "string" ? issue : null;
  } catch {
    return null;
  }
}

/**
 * The task already started for an issue, if any: the one whose brief records it, else one
 * from before short ids, named with the service and a hash, or with neither. Never renamed.
 */
export function findIssueTask(root: string, issue: IssueRef, context: IssueContext): string | null {
  const key = `${issue.repo}#${issue.number}`;
  let folders: string[] = [];
  try {
    folders = readdirSync(path.join(root, "tasks"), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  } catch {
    // No tasks yet.
  }
  const recorded = folders.find((folder) => ID.test(folder) && briefIssue(root, folder)?.toLowerCase() === key.toLowerCase());
  if (recorded) return recorded;
  const older = [...context.services.map((service) => taskId(`${service}:${key}`)), legacyTaskId(key)];
  return older.find((id): id is string => id !== null && exists(root, id)) ?? null;
}

/** The task for a reference of any form: its folder name, or an issue (16, #16, owner/repo#16, its URL). */
export function findTask(root: string, ref: string, context: IssueContext): string | null {
  const word = ref.trim();
  if (exists(root, word)) return word;
  const issue = parseIssueRef(word, context.own);
  return issue ? findIssueTask(root, issue, context) : null;
}

/** The id for a new task from an issue, and the shorter one it gave way to, if something else had taken it. */
export function newIssueTaskId(root: string, issue: IssueRef, context: IssueContext): { id: string; taken: string | null } {
  const ids = issueTaskIds(issue, context);
  const free = ids.find((id) => !exists(root, id));
  if (free) return { id: free, taken: free === ids[0] ? null : ids[0]! };
  return { id: taskId(`${context.services[0] ?? "issue"}:${issue.repo}#${issue.number}`), taken: ids[0] ?? null };
}

export interface BriefContext {
  id: string;
  title: string;
  branch: string;
  /** The issue it was started from, as owner/repo#N. */
  issue?: string;
  /** Files in the workspace about this task, relative to the workspace root. */
  sources: string[];
  /** Whether the code repository has a PR template. */
  prTemplate: string | null;
  /** Links outside the scope, not fetched. */
  notFetched?: string[];
}

function brief(context: BriefContext): string {
  const sources =
    context.sources.length > 0
      ? context.sources.map((file) => `- [${file.split(path.sep).join("/")}](${path.posix.relative(`tasks/${context.id}`, file.split(path.sep).join("/"))})`).join("\n")
      : "_None found. Add links to the ticket, specs and designs this task needs._";
  const outside =
    context.notFetched && context.notFetched.length > 0
      ? `\n\nOutside this workspace's scope, so not fetched. Each says how to fetch it:\n\n${context.notFetched.map((link) => `- ${link}`).join("\n")}`
      : "";

  const prDescription = context.prTemplate
    ? `following the repository's own template at \`repository/${context.prTemplate}\`, with the same headings`
    : "saying what changed and why, and how it was tested";

  return `---
id: ${JSON.stringify(context.id)}
title: ${JSON.stringify(context.title)}
branch: ${JSON.stringify(context.branch)}
worktree: ${JSON.stringify(`worktrees/${context.id}`)}${context.issue ? `\nissue: ${JSON.stringify(context.issue)}` : ""}
---

# ${context.title}

> Written by \`dev task start\`. Fill in the sections from the sources below, then keep
> this as the thing you load for this task, not the raw sources.

## Sources

${sources}${outside}

## What we're building

_One paragraph: what changes, for whom, and why._

## Acceptance criteria

- [ ] …

## Constraints and decisions

_Anything that limits the approach, and decisions made along the way._

## Out of scope

## Open questions

_Anything that needs a person's answer. If one blocks the work, stop and ask._

## When done

Write \`pr-description.md\` in this folder, ${prDescription}. Leave any checkboxes
unticked: they're the author's own statements. Then stop. Pushing and opening the PR are
the person's call.
`;
}

const PROGRESS = (id: string) => `# Progress

Keep this current while working on ${id}, so the work survives the session ending.

## Done

## Next step

_The very next thing to do. Write it before stopping for any reason._

## Notes
`;

/** Writes the brief and progress note if they're missing. Never replaces either. */
export async function writeTaskNotes(root: string, context: BriefContext): Promise<string[]> {
  const dir = taskDir(root, context.id);
  await mkdir(dir, { recursive: true });
  const written: string[] = [];
  for (const [name, content] of [["brief.md", brief(context)], ["progress.md", PROGRESS(context.id)]] as const) {
    const file = path.join(dir, name);
    if (existsSync(file)) continue;
    if (!await createOnly(file, content)) continue;
    written.push(path.join("tasks", context.id, name));
  }
  return written;
}

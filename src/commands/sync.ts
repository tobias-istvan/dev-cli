import { splitFrontMatter } from "../core/front-matter.ts";
import { buildServiceIndex, serviceFiles } from "../core/indexes.ts";
import { createLocalizer, localizeFile, readOutside, scopeCommand, writeOutside } from "../core/links.ts";
import type { Registry } from "../plugins/registry.ts";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { Output, Reference, ServiceEntry, SyncReport } from "../plugins/types.ts";
import { DEFAULT_DEPTH, defaultSync, workspaceServiceContext } from "../core/context.ts";
import { DevError, NotFound, OutsideScope } from "../core/output.ts";
import { count, step } from "../core/progress.ts";
import { describeRefresh, markRefresh, refreshState } from "../core/refresh.ts";
import type { ProjectConfig } from "../core/project-config.ts";
import { loadConfig } from "../core/project-config.ts";
import { enabledServices } from "../core/scaffold.ts";
import { requireWorkspaceRoot } from "../core/workspace.ts";

function describe(report: SyncReport): string {
  const parts = [`${report.added} new`, `${report.updated} updated`, `${report.removed} removed`];
  if (report.failed.length > 0) parts.push(`${report.failed.length} failed`);
  return parts.join(", ");
}

export interface SyncOptions {
  /** Sync the whole scope of every service for this run, whatever dev.yaml says. */
  full?: boolean;
  /** How many levels of references to follow into every service, over what dev.yaml says. */
  depth?: number | "unlimited";
  recover?: boolean;
}

/**
 * Whether a service syncs only what's referenced. Task sources always sync in full. A docs
 * service is referenced unless `--full` or its "sync: full" in dev.yaml says otherwise, or
 * it can't refresh what's here.
 */
function referencedMode(config: ProjectConfig, entry: ServiceEntry, options: SyncOptions): boolean {
  if (entry.service.tasks || entry.service.role !== "connected" || options.full) return false;
  return (config.services.find((s) => s.service === entry.key)?.sync ?? defaultSync(entry)) === "referenced";
}

/** How many levels of references are followed into a service. */
function depthOf(config: ProjectConfig, entry: ServiceEntry, options: SyncOptions): number {
  const depth = options.depth ?? config.services.find((s) => s.service === entry.key)?.depth ?? DEFAULT_DEPTH;
  return depth === "unlimited" ? Infinity : depth;
}

/** A reference somewhere in the workspace, with every file that points to it. */
interface Found {
  entry: ServiceEntry;
  reference: Reference;
  sources: Set<string>;
  outside: boolean;
}

/**
 * Fetches what the workspace's own items point to, in rounds. The first round reads open
 * tasks, open PRs, and everything in a scope, like a spec's links, and fetches what they
 * link to: depth 1. Each next round reads what the last one reached, for further links:
 * depth 2, and so on, until nothing new turns up or a service's depth is reached. A
 * reference is fetched once, so a cycle of pages that link each other ends. A round spans
 * every service, since a ticket can link a Notion page that links a Confluence page.
 *
 * Each service only fetches within its scope unless told otherwise, and says which links it
 * left out, wherever they were found, and the command that brings each one in. Items already
 * here are left for the sync itself, but their links are still followed.
 */
async function sweep(root: string, config: ProjectConfig, registry: Registry, out: Output, entries: ServiceEntry[], options: SyncOptions): Promise<boolean> {
  let ok = true;
  const enabled = enabledServices(config, registry);
  // Each text with where it came from, so a link outside the scope can say who points to it.
  type Texts = Array<{ source: string; text: string }>;
  let texts: Texts = [];
  const read = new Set<string>();
  const add = async (file: string, source: string, into: Texts): Promise<void> => {
    if (read.has(file) || !existsSync(path.join(root, file))) return;
    read.add(file);
    into.push({ source, text: await readFile(path.join(root, file), "utf8") });
  };
  for (const entry of enabled) {
    if (entry.service.role !== "connected") continue;
    try {
      if (entry.service.tasks) {
        for (const task of await entry.service.tasks.list(workspaceServiceContext(root, entry, config, registry, out))) {
          if (task.done) continue;
          for (const file of [task.file, ...(task.related ?? [])]) await add(file, file === task.file ? task.id : path.basename(path.dirname(file)), texts);
        }
      } else {
        for (const file of serviceFiles(root, entry.service)) {
          const { data } = splitFrontMatter(await readFile(path.join(root, file), "utf8"));
          if (data?.inScope === true) await add(file, String(data.title || data.id), texts);
        }
      }
    } catch (error) {
      ok = false;
      out.warn(`${entry.service.title}: could not enumerate references. ${(error as Error).message}`);
    }
  }
  // Open PRs under review point to tickets and specs too.
  for (const [reviewFolder, description] of [["pull-requests", "pr-description.md"], ["merge-requests", "mr-description.md"]] as const) {
    const pulls = path.join(root, reviewFolder);
    if (existsSync(pulls)) {
      for (const name of await readdir(pulls)) {
        const file = path.join(pulls, name, description);
        if (/^\d+$/.test(name) && existsSync(file)) {
          const text = await readFile(file, "utf8");
          if (/^status: (open|draft)$/m.test(text)) texts.push({ source: `${reviewFolder === "pull-requests" ? "PR #" : "MR !"}${name}`, text });
        }
      }
    }
  }
  if (texts.length === 0) return ok;

  const targets = entries.filter((entry) => entry.service.links && entry.service.role === "connected");
  const contexts = new Map(targets.map((entry) => {
    const context = workspaceServiceContext(root, entry, config, registry, out);
    context.deferIndex = true;
    return [entry, context] as const;
  }));
  const folderOf = (entry: ServiceEntry): string => entry.service.index?.folder ?? entry.service.id;
  // Every reference once, whichever round found it.
  const known = new Map<string, Found>();
  // References beyond the depth of the service they point into, which nothing fetched.
  const capped = new Set<string>();
  const perRound: number[] = [];

  for (let round = 1; texts.length > 0; round++) {
    const fresh = new Map<ServiceEntry, Found[]>();
    for (const { source, text } of texts) {
      for (const entry of targets) {
        const links = entry.service.links!;
        const context = contexts.get(entry)!;
        for (const reference of links.find(text, context)) {
          const key = `${entry.key} ${reference.id}`;
          const found = known.get(key);
          if (found) {
            found.sources.add(source);
            if (reference.url && !found.reference.url) found.reference = reference;
          } else if (round > depthOf(config, entry, options)) {
            if (!reference.uncertain && !(await links.local?.(context, reference))) capped.add(key);
          } else {
            const created = { entry, reference, sources: new Set([source]), outside: false };
            known.set(key, created);
            fresh.set(entry, [...(fresh.get(entry) ?? []), created]);
          }
        }
      }
    }
    if (fresh.size === 0) break;

    const reached: string[] = [];
    const added: string[] = [];
    perRound[round - 1] = 0;
    for (const [entry, references] of fresh) {
      const links = entry.service.links!;
      const context = contexts.get(entry)!;
      const before = await localFiles(root, folderOf(entry));
      await step(out, `Following links to ${entry.service.title}${round > 1 ? `, depth ${round}` : ""}`, async (report) => {
        let done = 0;
        for (const found of references) {
          report(`${done++} of ${count(references.length, "link")}`);
          context.progress = (detail) => report(`${done} of ${count(references.length, "link")}, ${detail}`);
          try {
            const file = (await links.local?.(context, found.reference)) || (await links.fetch(context, found.reference));
            reached.push(path.isAbsolute(file) ? path.relative(root, file) : file);
          } catch (error) {
            if (error instanceof OutsideScope) found.outside = !found.reference.uncertain;
            // A link to something deleted is the page's problem, not a failed sync.
            else if (!(error instanceof NotFound)) { ok = false; out.warn(`  ${entry.service.title}: couldn't fetch ${found.reference.id}. ${(error as Error).message}`); }
          }
        }
      });
      buildServiceIndex(root, entry.service);
      const fetched = Math.max(0, (await localFiles(root, folderOf(entry))) - before);
      if (fetched > 0) added.push(`${entry.service.title} ${fetched}`);
      perRound[round - 1] = (perRound[round - 1] ?? 0) + fetched;
    }
    if (added.length > 0) out.info(`References, depth ${round}: ${perRound[round - 1]} new (${added.join(", ")}).`);

    // What this round reached is read for the next one's links.
    texts = [];
    for (const file of reached) {
      if (read.has(file) || !existsSync(path.join(root, file))) continue;
      const { data } = splitFrontMatter(await readFile(path.join(root, file), "utf8"));
      await add(file, String(data?.title || data?.id || file), texts);
    }
  }

  if (perRound.some((fetched) => fetched > 0)) out.info(`Followed references ${perRound.length === 1 ? "1 level" : `${perRound.length} levels`} deep.`);
  if (capped.size > 0) {
    out.info(`Stopped at the depth limit: ${count(capped.size, "more link")} in the fetched items weren't followed. To go deeper, run "dev sync --depth <n>", or set "depth" for the service in dev.yaml.`);
  }

  const state = readOutside(root);
  for (const entry of targets) {
    const outside = [...known.values()].filter((found) => found.entry === entry && found.outside);
    state[entry.key] = outside.map((item) => item.reference.id).sort();
    if (outside.length > 0) {
      out.info(`${entry.service.title}: ${outside.length} linked item${outside.length === 1 ? " is" : "s are"} outside the scope, so not fetched:`);
      for (const item of outside) {
        out.info(`  ${item.reference.url ?? item.reference.id}\n    linked from ${[...item.sources].sort().join(", ")}\n    to fetch it: ${scopeCommand(entry.service, item.reference)}`);
      }
      out.info(`  Then run "dev sync ${entry.service.id}". Or set "fetch: anywhere" for ${entry.service.id} in dev.yaml to follow every link.`);
    }
  }
  writeOutside(root, state);
  return ok;
}

/**
 * Points the links in every mirrored file at the local copies, now that everything the
 * sync fetched is on disk. Also redoes links whose copy moved, and lists the ones outside
 * a scope in the files that link to them.
 */
async function localizeFiles(root: string, config: ProjectConfig, registry: Registry, out: Output): Promise<void> {
  const localize = createLocalizer({ root, config, registry, out, contextFor: (entry) => workspaceServiceContext(root, entry, config, registry, out) });
  const files = enabledServices(config, registry).filter((entry) => entry.service.role === "connected").flatMap((entry) => serviceFiles(root, entry.service));
  await step(out, "Pointing links at the local copies", async (report) => {
    for (const [i, file] of files.entries()) {
      report(`${i} of ${count(files.length, "file")}`);
      await localizeFile(path.join(root, file), localize);
    }
  });
}

async function localFiles(root: string, folder: string): Promise<number> {
  try {
    return (await readdir(path.join(root, folder), { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile() && ["index.md", "design.md", "issue.md", "ticket.md", "item.md"].includes(entry.name)).length - (existsSync(path.join(root, folder, "index.md")) ? 1 : 0);
  } catch {
    return 0;
  }
}

/** Syncs services one after another, then follows what the tasks point to. One failing never stops the rest. */
export async function syncServices(root: string, config: ProjectConfig, registry: Registry, out: Output, entries: ServiceEntry[], options: SyncOptions = {}): Promise<boolean> {
  let ok = true;
  // Docs services in referenced mode with nothing here yet, named once together.
  const empty: string[] = [];
  for (const entry of entries) {
    const referenced = referencedMode(config, entry, options);
    if (referenced && entry.service.refresh && serviceFiles(root, entry.service).length === 0) empty.push(entry.service.title);
    const run = referenced ? entry.service.refresh : entry.service.sync;
    if (!run) {
      if (referenced && entry.service.sync) out.info(`${entry.service.title}: skipped, it can only sync in full.`);
      continue;
    }
    try {
      const title = `${entry.service.title}${referenced ? " (referenced only)" : ""}`;
      const report = await step(
        out,
        `Syncing ${title}`,
        (progress) => run({ ...workspaceServiceContext(root, entry, config, registry, out), progress }, { full: false }),
        (result) => `${title}: ${describe(result)}.`,
      );
      for (const failure of report.failed) out.warn(`  ${failure.id}: ${failure.reason}`);
      for (const warning of report.warnings ?? []) out.warn(`  ${warning}`);
      if (report.failed.length > 0) ok = false;
      else {
        const { atomicWriteSync } = await import("../core/files.ts");
        atomicWriteSync(path.join(root, ".dev/state/sync-times", `${entry.service.id}.json`), JSON.stringify({ completed: new Date().toISOString() }));
      }
    } catch (error) {
      ok = false;
      const fix = (error as { fix?: string }).fix;
      out.warn(`${entry.service.title}: failed. ${(error as Error).message}${fix ? ` ${fix}` : ""}`);
    }
  }
  if (empty.length > 0) out.info(`${empty.join(" and ")} ${empty.length === 1 ? "has" : "have"} nothing in the workspace yet, so only what tasks and PRs point to is fetched. To fetch the whole scope, run "dev sync --full".`);
  // Syncing a task source also fetches what its tasks point to, from every other service.
  const targets = entries.some((entry) => entry.service.tasks) ? enabledServices(config, registry) : entries;
  ok = (await sweep(root, config, registry, out, targets, options)) && ok;
  try {
    await localizeFiles(root, config, registry, out);
  } catch (error) {
    ok = false;
    out.warn(`Couldn't point links at the local copies. ${(error as Error).message}`);
  }
  return ok;
}

export async function runSync(registry: Registry, out: Output, only: string | undefined, options: SyncOptions): Promise<void> {
  const root = requireWorkspaceRoot();
  const config = loadConfig(root);
  const enabled = enabledServices(config, registry).filter((entry) => entry.service.sync || entry.service.refresh);
  const targets = only ? enabled.filter((entry) => entry.service.id === only || entry.key === only) : enabled;

  if (only && targets.length === 0) throw new DevError(`"${only}" isn't an enabled service that syncs.`, 'Run "dev doctor" to see what is enabled.');
  if (targets.length === 0) {
    out.info("Nothing to sync: no enabled service syncs anything.");
    return;
  }
  const state = refreshState(root);
  if (state.running) throw new DevError(`A sync is already running: ${describeRefresh(state.refresh)}.`, 'Wait for it: "dev day status" says when it\'s done.');
  const clear = markRefresh(root, `dev sync${only ? ` ${only}` : ""}${options.full ? " --full" : ""}${options.depth === undefined ? "" : ` --depth ${options.depth}`}`, Boolean(options.recover));
  let ok: boolean;
  try {
    ok = await syncServices(root, config, registry, out, targets, options);
  } finally {
    clear();
  }
  out.info(ok ? "Done: synced. Review the changes before committing them." : "Done, with failures. Run it again to retry.");
  if (!ok) process.exitCode = 1;
}

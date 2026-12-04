import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gitClone } from "../../src/core/run.ts";
import type { Plugin } from "../../src/plugins/types.ts";

/**
 * A plugin for tests that names items the way GitHub and GitLab do, owner/name#N. "issues"
 * recognises and fetches them, "board" only lists items it already holds, as GitHub
 * Projects does. Never reaches the network.
 */
const plugin: Plugin = {
  name: "tracker",
  title: "Tracker",
  description: "A plugin for tests",
  login: {
    methods: [{ kind: "token", title: "Token" }],
    async login() {
      return { account: "tester", credentials: { token: "good" } };
    },
    async check() {
      return { ok: true, account: "tester" };
    },
  },
  secrets: () => [],
  services: [
    {
      id: "code",
      title: "Tracker code",
      description: "Hosts the repository",
      role: "versioning",
      scope: { describe: () => "the repository", choose: async () => ({}), validate: () => [] },
      versioning: {
        listRepositories: async () => [{ id: "acme/web" }],
        cloneUrl: (repository) => `https://tracker.test/${repository}.git`,
        clone: (_context, _credentials, repository, target, url) => gitClone(url ?? `https://tracker.test/${repository}.git`, target),
      },
    },
    {
      id: "issues",
      title: "Tracker issues",
      description: "Issues",
      role: "connected",
      scope: { describe: () => "issues", choose: async () => ({}), validate: () => [] },
      links: {
        find: (text) => {
          const found = new Map<string, { service: string; id: string; url?: string }>();
          for (const match of text.matchAll(/https:\/\/tracker\.test\/((?:[\w.-]+\/)*[\w.-]+?)\/issues\/(\d+)/g)) {
            found.set(`${match[1]}#${match[2]}`, { service: "tracker:issues", id: `${match[1]}#${match[2]}`, url: match[0] });
          }
          for (const match of text.matchAll(/(?<![\w/])((?:[\w.-]+\/)+[\w.-]+)#(\d+)\b/g)) {
            if (!found.has(match[0])) found.set(match[0], { service: "tracker:issues", id: match[0] });
          }
          return [...found.values()];
        },
        async fetch(context, reference) {
          const file = path.join(context.folder ?? context.root, `${reference.id.replace(/[/#]/g, "-")}.md`);
          mkdirSync(path.dirname(file), { recursive: true });
          writeFileSync(file, `# ${reference.id}\n`);
          return file;
        },
      },
      contribute: {
        async taskStart(context, reference) {
          return {
            title: "Resolve every path through a layout",
            type: "feature",
            files: [path.relative(context.root, path.join(context.folder ?? context.root, `${reference.id.replace(/[/#]/g, "-")}.md`))],
            references: [],
          };
        },
      },
    },
    {
      id: "board",
      title: "Tracker board",
      description: "A board of items",
      role: "connected",
      scope: { describe: () => "the board", choose: async () => ({}), validate: () => [] },
      tasks: {
        async list() {
          return [{ id: "acme/web#16", title: "Resolve every path through a layout", status: "Todo", done: false, mine: true, inScope: true, via: "scope", file: "board/16.md" }];
        },
      },
    },
  ],
};

export default plugin;

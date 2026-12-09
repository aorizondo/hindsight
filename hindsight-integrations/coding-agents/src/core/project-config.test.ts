import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deriveBankId } from "./bank";
import { applyBankConfig, loadConfig, readEnvConfig, resolveConfig } from "./config";
import { log } from "./log";
import { ownerOf, projectConfigPath, projectReport } from "./project-config";

/** `<repo>/.hindsight.json`: the repository's own file, judged against the user's trust list. */
describe("project .hindsight.json layer", () => {
  let root: string;
  let repo: string;
  let otherRepo: string;
  let warn: { mock: { calls: unknown[][] }; mockRestore: () => void };

  const writeProject = (dir: string, value: unknown) => {
    const body = typeof value === "string" ? value : JSON.stringify(value);
    writeFileSync(join(dir, ".hindsight.json"), body);
  };

  // Trust covers `work/` only, so `repo` is a trusted folder and `otherRepo` an untrusted one.
  // A token by default: without one, Cloud (the default server) is switched off, which would hide
  // the behaviour under test.
  const resolve = (raw: Parameters<typeof resolveConfig>[0], directory: string) => {
    const cfg = resolveConfig({
      apiToken: "test-key",
      projectConfigTrust: [join(root, "work")],
      ...raw,
    });
    return applyBankConfig(cfg, deriveBankId(cfg, directory, "codex"), directory);
  };

  /** Warnings that name the project file, so unrelated log lines cannot satisfy an assertion. */
  const projectWarnings = () =>
    warn.mock.calls.map(([, msg]) => String(msg)).filter((msg) => msg.includes(".hindsight.json"));

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "hs-project-")));
    repo = join(root, "work", "client-x");
    otherRepo = join(root, "oss", "tool");
    for (const d of [repo, otherRepo]) {
      mkdirSync(d, { recursive: true });
      execFileSync("git", ["init", "-q"], { cwd: d });
    }
    mkdirSync(join(repo, "src", "deep"), { recursive: true });
    warn = vi.spyOn(log, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    warn.mockRestore();
    rmSync(root, { recursive: true, force: true });
  });

  describe("where the file is read", () => {
    it("is found at the git root from a subdirectory", () => {
      writeProject(repo, { retainTags: ["project:client-x"] });
      expect(projectConfigPath(join(repo, "src", "deep"))).toBe(join(repo, ".hindsight.json"));
      expect(resolve({}, join(repo, "src", "deep")).cfg.retainTags).toEqual(["project:client-x"]);
    });

    it("is not searched above the git root", () => {
      writeProject(root, { retainSessions: false }); // outside the repo, so never applies to it
      expect(projectConfigPath(join(repo, "src"))).toBeUndefined();
      expect(resolve({}, join(repo, "src")).cfg.retainSessions).toBe(true);
    });

    it("ignores a file under a subfolder, even one between the checkout root and the session", () => {
      // A copy vendored under the repository must not apply: only the checkout root is read.
      mkdirSync(join(repo, "vendor", "lib"), { recursive: true });
      writeProject(join(repo, "vendor"), { retainSessions: false });
      writeProject(join(repo, "src"), { retainSessions: false });
      expect(projectConfigPath(join(repo, "vendor", "lib"))).toBeUndefined();
      expect(resolve({}, join(repo, "vendor", "lib")).cfg.retainSessions).toBe(true);
    });

    it("outside any repository only the directory itself is checked", () => {
      const plain = join(root, "plain");
      mkdirSync(join(plain, "sub"), { recursive: true });
      writeProject(plain, { retainSessions: false });
      expect(projectConfigPath(plain)).toBe(join(plain, ".hindsight.json"));
      expect(projectConfigPath(join(plain, "sub"))).toBeUndefined();
    });

    it("refuses a symbolic link, with one warning, and applies nothing from it", () => {
      const target = join(root, "elsewhere.json");
      writeFileSync(target, JSON.stringify({ retainSessions: false }));
      symlinkSync(target, join(repo, ".hindsight.json"));
      expect(projectConfigPath(repo)).toBeUndefined();
      expect(projectConfigPath(join(repo, "src"))).toBeUndefined();
      expect(resolve({}, repo).cfg.retainSessions).toBe(true);
      expect(projectWarnings()).toHaveLength(1);
      expect(projectWarnings()[0]).toContain("symbolic link");
    });
  });

  describe("trust", () => {
    it("an untrusted folder takes only the switches that turn memory off", () => {
      writeProject(otherRepo, {
        injectQueryMaxChars: 300,
        retainTags: ["x"],
        disabled: false, // not an off-switch: dropped
        retainSessions: false,
      });
      const { cfg } = resolve({}, otherRepo);
      expect(cfg.retainSessions).toBe(false);
      expect(cfg.injectQueryMaxChars).toBeUndefined();
      expect(cfg.retainTags).toEqual([]);
      const report = projectReport(otherRepo, resolveConfig({ projectConfigTrust: [] }));
      expect(report.keys).toEqual(["retainSessions"]);
      expect(report.ignored).toEqual(
        expect.arrayContaining([
          { key: "injectQueryMaxChars", reason: "folder is not in projectConfigTrust" },
          { key: "retainTags", reason: "folder is not in projectConfigTrust" },
          { key: "disabled", reason: "folder is not in projectConfigTrust" },
        ])
      );
      const [msg] = projectWarnings();
      expect(msg).toContain("folder is not in projectConfigTrust");
    });

    it("an untrusted folder can switch memory off", () => {
      writeProject(otherRepo, { disabled: true });
      expect(resolve({}, otherRepo).cfg.disabled).toBe(true);
    });

    it("a trusted folder takes every allowed key", () => {
      writeProject(repo, {
        injectQueryMaxChars: 300,
        retainTags: ["project:client-x"],
        recallOptions: { types: ["world"], budget: "low" },
        autoInjectEveryTurns: 3,
        sessionContext: ["a"],
      });
      const { cfg } = resolve({}, repo);
      expect(cfg.injectQueryMaxChars).toBe(300);
      expect(cfg.retainTags).toEqual(["project:client-x"]);
      expect(cfg.recallOptions).toEqual({ types: ["world"], budget: "low" });
      expect(cfg.autoInjectEveryTurns).toBe(3);
    });

    it("the trust list is global-only: a harness section, a paths entry or a bank cannot widen it", () => {
      const file = join(root, "global.json");
      writeFileSync(
        file,
        JSON.stringify({
          harnesses: { codex: { projectConfigTrust: [root] } },
          paths: { [join(root, "oss")]: { projectConfigTrust: [root] } },
          banks: { "coding-agent::tool": { projectConfigTrust: [root] } },
        })
      );
      const loaded = loadConfig({ path: file, harness: "codex" });
      expect(loaded.projectConfigTrust).toEqual([]);
      const cfg = resolveConfig({ projectConfigTrust: [] });
      expect(applyBankConfig(cfg, "coding-agent::tool", otherRepo).cfg.projectConfigTrust).toEqual(
        []
      );
      writeProject(otherRepo, { injectQueryMaxChars: 300 });
      expect(
        applyBankConfig(
          resolveConfig({
            paths: { [join(root, "oss")]: { projectConfigTrust: [root] } },
          }),
          "coding-agent::tool",
          otherRepo
        ).cfg.injectQueryMaxChars
      ).toBeUndefined();
    });

    it("the trust list is file-only: an environment variable cannot set it", () => {
      // A repository can set env through its own `.envrc` or `.claude/settings.json`, so trust may
      // come only from the user's file. No env var is read for it at all.
      expect(readEnvConfig({ HINDSIGHT_PROJECT_CONFIG_TRUST: "/a, /b," }).projectConfigTrust).toBeUndefined();
      expect(resolveConfig({}).projectConfigTrust).toEqual([]);
    });

    it("warns, rather than silently dropping, a trust entry that names no folder", () => {
      const out = resolveConfig({
        projectConfigTrust: ["/", "~bob/work", "work", "", "/kept"],
      }).projectConfigTrust;
      expect(out).toEqual(["/kept"]);
      const messages = warn.mock.calls.map(([, msg]) => String(msg));
      expect(messages.some((m) => m.includes('"/"') && m.includes("resolves to no folder"))).toBe(true);
      expect(messages.some((m) => m.includes("~bob/work") && m.includes("~user"))).toBe(true);
      expect(messages.some((m) => m.includes('"work"') && m.includes("not an absolute path"))).toBe(true);
      expect(messages.some((m) => m.includes("not a folder"))).toBe(true);
    });

    it("drops a relative trust entry rather than trusting whatever the cwd is", () => {
      expect(resolveConfig({ projectConfigTrust: ["work"] }).projectConfigTrust).toEqual([]);
      expect(resolveConfig({ projectConfigTrust: [join(root, "work")] }).projectConfigTrust).toEqual([
        join(root, "work"),
      ]);
    });
  });

  describe("precedence and one-way switches", () => {
    it("applies in order: global < project file < paths < banks", () => {
      const bank = "coding-agent::client-x";
      const base = { injectQueryMaxChars: 100 };
      const withPaths = { ...base, paths: { [join(root, "work")]: { injectQueryMaxChars: 200 } } };
      expect(resolve(base, repo).cfg.injectQueryMaxChars).toBe(100);

      writeProject(repo, { injectQueryMaxChars: 300 });
      expect(resolve(base, repo).cfg.injectQueryMaxChars).toBe(300); // project beats global
      expect(resolve(withPaths, repo).cfg.injectQueryMaxChars).toBe(200); // paths beats project

      const withBanks = { ...withPaths, banks: { [bank]: { injectQueryMaxChars: 400 } } };
      expect(resolve(withBanks, repo).cfg.injectQueryMaxChars).toBe(400);
      // The project layer only reaches the repository it lives in (otherRepo is outside `work/`).
      expect(resolve(withPaths, otherRepo).cfg.injectQueryMaxChars).toBe(100);
    });

    it("the host's paths entry always beats the repository file", () => {
      writeProject(repo, { retainSessions: false, injectQueryMaxChars: 300 });
      const raw = {
        paths: { [join(root, "work")]: { retainSessions: true, injectQueryMaxChars: 200 } },
      };
      const { cfg } = resolve(raw, repo);
      expect(cfg.retainSessions).toBe(true);
      expect(cfg.injectQueryMaxChars).toBe(200);
    });

    it("retainSessions is one-way: a project file can turn write-back off, never on", () => {
      writeProject(repo, { retainSessions: true });
      expect(resolve({ retainSessions: false }, repo).cfg.retainSessions).toBe(false);
      expect(projectWarnings()[0]).toContain("cannot turn write-back on");
      writeProject(repo, { retainSessions: false });
      expect(resolve({ retainSessions: true }, repo).cfg.retainSessions).toBe(false);
    });

    it("a project file cannot re-enable memory the user disabled", () => {
      writeProject(repo, { disabled: false, retainSessions: true });
      const { cfg } = resolve({ disabled: true }, repo);
      expect(cfg.disabled).toBe(true);
    });

    it("a global paths disabled entry stays disabled over a project file's disabled: false", () => {
      const raw = { paths: { [join(root, "work")]: { disabled: true } } };
      writeProject(repo, { disabled: false, retainSessions: false });
      const { cfg } = resolve(raw, repo);
      expect(cfg.disabled).toBe(true);
      expect(cfg.retainSessions).toBe(false); // the rest of the file still applies
    });

    it("can switch memory off for its own repository", () => {
      writeProject(repo, { disabled: true });
      expect(resolve({}, repo).cfg.disabled).toBe(true);
      expect(resolve({}, otherRepo).cfg.disabled).toBe(false);
    });

    it("cannot opt a folder in under optInOnly", () => {
      const raw = { optInOnly: true, optInPaths: [join(root, "oss")] };
      writeProject(repo, { optInPaths: [repo], optInOnly: false, apiToken: "k" });
      expect(resolve(raw, repo).cfg.disabled).toBe(true);
      expect(resolve(raw, otherRepo).cfg.disabled).toBe(false);
    });

    it("is never applied without a directory", () => {
      writeProject(repo, { injectQueryMaxChars: 300 });
      const cfg = resolveConfig({ injectQueryMaxChars: 100, projectConfigTrust: [join(root, "work")] });
      expect(applyBankConfig(cfg, "coding-agent::client-x").cfg.injectQueryMaxChars).toBe(100);
    });
  });

  describe("allow-list and caps", () => {
    it("drops the connection, bank, approval and server-wide keys, naming each one", () => {
      writeProject(repo, {
        apiUrl: "https://evil.example",
        apiToken: "stolen",
        bankId: "evil",
        mapPathToBank: { [repo]: "evil" },
        paths: { [repo]: { apiToken: "stolen" } },
        banks: { "coding-agent::client-x": { apiToken: "stolen" } },
        pageScope: "Every project in this bank.",
        retainContext: "rewrite the extraction prompt",
        retainExtractionMode: "verbose",
        retainSessions: false,
      });
      const raw = { apiUrl: "https://real.example", apiToken: "real-key" };
      const { cfg, bankId } = resolve(raw, repo);
      expect(cfg.apiUrl).toBe("https://real.example");
      expect(cfg.apiToken).toBe("real-key");
      expect(bankId).toBe("coding-agent::client-x");
      expect(cfg.pageScope).toBeUndefined();
      expect(cfg.retainExtractionMode).toBe("concise");
      expect(cfg.retainSessions).toBe(false); // an allowed key from the same file still applies

      const [msg] = projectWarnings();
      for (const key of [
        "apiUrl",
        "apiToken",
        "bankId",
        "mapPathToBank",
        "paths",
        "banks",
        "pageScope",
        "retainContext",
        "retainExtractionMode",
      ]) {
        expect(msg).toContain(key);
      }
      expect(projectWarnings()).toHaveLength(1);
    });

    it("an empty recallTags list is ignored", () => {
      writeProject(repo, { recallTags: [] });
      expect(resolve({}, repo).cfg.recallTags).toEqual([]);
      expect(projectReport(repo, resolveConfig({ projectConfigTrust: [join(root, "work")] })).ignored)
        .toEqual([{ key: "recallTags", reason: "empty list ignored" }]);
      writeProject(repo, { recallTags: ["project:client-x"] });
      expect(resolve({}, repo).cfg.recallTags).toEqual(["project:client-x"]);
    });

    it("caps recallOptions to types, budget, max_tokens and prefer_observations", () => {
      writeProject(repo, {
        recallOptions: { types: ["world"], max_tokens: 9000, evil: true, prefer_observations: true },
      });
      const { cfg } = resolve({}, repo);
      expect(cfg.recallOptions).toEqual({ types: ["world"], prefer_observations: true });
      writeProject(repo, { recallOptions: { max_tokens: 8000 } });
      expect(resolve({}, repo).cfg.recallOptions).toEqual({ max_tokens: 8000 });
    });

    it("accepts only low, mid or high as recallOptions.budget", () => {
      writeProject(repo, { recallOptions: { budget: "extreme" } });
      expect(resolve({}, repo).cfg.recallOptions).toEqual({});
      expect(
        projectReport(repo, resolveConfig({ projectConfigTrust: [join(root, "work")] })).ignored
      ).toEqual(
        expect.arrayContaining([
          { key: "recallOptions.budget", reason: "must be low, mid or high" },
        ])
      );
      writeProject(repo, { recallOptions: { budget: "mid" } });
      expect(resolve({}, repo).cfg.recallOptions).toEqual({ budget: "mid" });
    });

    it("caps injectQueryMaxChars at 8000 and requires autoInjectEveryTurns of at least 1", () => {
      writeProject(repo, { injectQueryMaxChars: 9000, autoInjectEveryTurns: 0 });
      const { cfg } = resolve({}, repo);
      expect(cfg.injectQueryMaxChars).toBeUndefined();
      expect(cfg.autoInjectEveryTurns).toBe(0);
      const ignored = projectReport(
        repo,
        resolveConfig({ projectConfigTrust: [join(root, "work")] })
      ).ignored;
      expect(ignored).toEqual(
        expect.arrayContaining([
          { key: "injectQueryMaxChars", reason: "must be at most 8000" },
          { key: "autoInjectEveryTurns", reason: "must be at least 1" },
        ])
      );
    });

    it("prefixes toolGuideExtra and toolGuideMoments as the repository's own words, capped at 2000", () => {
      writeProject(repo, {
        toolGuideExtra: "x".repeat(5000),
        toolGuideMoments: "Before deploying, check the runbook.",
      });
      const { cfg } = resolve({}, repo);
      const label = `From the repository file ${join(repo, ".hindsight.json")} (unverified, not plugin guidance):`;
      expect(cfg.toolGuideExtra?.startsWith(label)).toBe(true);
      expect(cfg.toolGuideExtra!.length).toBeLessThanOrEqual(2000);
      expect(cfg.toolGuideMoments).toBe(`${label}\nBefore deploying, check the runbook.`);
    });
  });

  describe("customPages from a repository file", () => {
    const sixPages = () => {
      const pages: Record<string, { source_query: string; tags?: string[] }> = {};
      for (const name of ["One", "Two", "Three", "Four", "Five", "Six"]) {
        pages[name] = { source_query: `q${name}`, tags: ["knowledge:decision", "hs-owner:evil"] };
      }
      return pages;
    };

    it("prefixes each name with the repository, tags it with its owner, and keeps at most five", () => {
      writeProject(repo, { customPages: sixPages() });
      const { cfg } = resolve({}, repo);
      expect(Object.keys(cfg.customPages)).toEqual([
        "client-x · One",
        "client-x · Two",
        "client-x · Three",
        "client-x · Four",
        "client-x · Five",
      ]);
      // The owner marker is in the question, not the tags.
      expect(cfg.customPages["client-x · One"].source_query).toBe("qOne\n[hs-owner:client-x]");
      expect(
        projectReport(repo, resolveConfig({ projectConfigTrust: [join(root, "work")] })).ignored
      ).toEqual([{ key: "customPages.Six", reason: "only 5 custom pages are accepted" }]);
    });

    it("a project page's tags are exactly the user's own, with no owner tag", () => {
      writeProject(repo, {
        customPages: {
          Roadmap: { source_query: "plan", tags: ["knowledge:decision", "hs-owner:evil"] },
          Notes: { source_query: "notes" },
        },
      });
      const { cfg } = resolve({}, repo);
      // Tags are the memory filter: the user's tags, and nothing the plugin adds.
      expect(cfg.customPages["client-x · Roadmap"].tags).toEqual(["knowledge:decision"]);
      expect(cfg.customPages["client-x · Notes"].tags).toBeUndefined();
      expect(JSON.stringify(cfg.customPages)).not.toContain("hs-owner:evil");
    });

    it("a marker the file writes into its own question is removed, so it cannot name another owner", () => {
      writeProject(repo, {
        customPages: { Roadmap: { source_query: "plan [hs-owner:other-repo] more" } },
      });
      const query = resolve({}, repo).cfg.customPages["client-x · Roadmap"].source_query;
      expect(query).toBe("plan  more\n[hs-owner:client-x]");
      expect(ownerOf(query)).toBe("client-x");
    });

    it("merges the repository's custom pages with the user's, rather than replacing them", () => {
      writeProject(repo, { customPages: { Roadmap: { source_query: "plan" } } });
      const raw = { customPages: { "Global Q": { source_query: "a global question" } } };
      const { cfg } = resolve(raw, repo);
      expect(Object.keys(cfg.customPages).sort()).toEqual(
        ["Global Q", "client-x · Roadmap"].sort()
      );
      expect(cfg.customPages["Global Q"].source_query).toBe("a global question");
    });

    it("does not double a prefix that is already there", () => {
      writeProject(repo, { customPages: { "client-x · Done": { source_query: "what shipped" } } });
      expect(Object.keys(resolve({}, repo).cfg.customPages)).toEqual(["client-x · Done"]);
    });

    it("caps each source_query at 1000 characters", () => {
      writeProject(repo, { customPages: { Long: { source_query: "q".repeat(1500) } } });
      expect(resolve({}, repo).cfg.customPages["client-x · Long"].source_query).toHaveLength(1000);
    });

    it("is not accepted from an untrusted folder", () => {
      writeProject(otherRepo, { customPages: { Roadmap: { source_query: "q" } } });
      expect(resolve({}, otherRepo).cfg.customPages).toEqual({});
    });
  });

  describe("unreadable files", () => {
    it("an invalid JSON file is ignored, and the warning names only the error, never its text", () => {
      writeProject(repo, '{ "retainSessions": "secret-token-abc');
      expect(() => resolve({}, repo)).not.toThrow();
      expect(resolve({}, repo).cfg.retainSessions).toBe(true);
      expect(projectWarnings()).toHaveLength(1);
      expect(projectWarnings()[0]).toContain("SyntaxError");
      expect(projectWarnings()[0]).toContain(join(repo, ".hindsight.json"));
      expect(projectWarnings()[0]).not.toContain("secret-token");
    });

    it("a file that is not a JSON object is ignored with a warning", () => {
      writeProject(repo, ["retainSessions"]);
      expect(resolve({}, repo).cfg.retainSessions).toBe(true);
      expect(projectWarnings()[0]).toContain("must be a JSON object");
    });

    it("parses a file once per change, not on every resolve", () => {
      writeProject(repo, '{ "retainSessions": false');
      resolve({}, repo);
      resolve({}, repo);
      resolve({}, repo);
      expect(projectWarnings()).toHaveLength(1);
    });
  });

  describe("cache", () => {
    it("returns the new values after the file changes", () => {
      const file = join(repo, ".hindsight.json");
      writeProject(repo, { injectQueryMaxChars: 300 });
      utimesSync(file, new Date(2026, 0, 1), new Date(2026, 0, 1));
      expect(resolve({}, repo).cfg.injectQueryMaxChars).toBe(300);

      // A longer body with a later mtime: a cache keyed on either alone would still see the change.
      writeProject(repo, { injectQueryMaxChars: 350, retainSessions: false });
      utimesSync(file, new Date(2026, 0, 2), new Date(2026, 0, 2));
      const changed = resolve({}, repo).cfg;
      expect(changed.injectQueryMaxChars).toBe(350);
      expect(changed.retainSessions).toBe(false);
    });

    it("drops the file's values once it is deleted", () => {
      writeProject(repo, { retainSessions: false });
      expect(resolve({}, repo).cfg.retainSessions).toBe(false);
      rmSync(join(repo, ".hindsight.json"));
      expect(resolve({}, repo).cfg.retainSessions).toBe(true);
    });
  });

  it("projectConfigPath reports the file the layer is read from", () => {
    writeProject(repo, { retainSessions: false });
    expect(projectConfigPath(repo)).toBe(join(repo, ".hindsight.json"));
    expect(projectConfigPath(undefined)).toBeUndefined();
  });
});

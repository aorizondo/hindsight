/**
 * The repository's own config file: `<checkout>/.hindsight.json`.
 *
 * It travels with the repository, so it is UNTRUSTED. What it may set depends on where the folder is:
 *   - inside a prefix the user lists in `projectConfigTrust` (global config only), it may set every key
 *     in TRUSTED_KEYS below;
 *   - anywhere else, it may only switch memory OFF: `disabled: true` and `retainSessions: false`.
 * It can never reach the endpoint, the credential, the bank, the approval, or a setting that changes
 * the server or other projects' pages. Those stay in the user's own configuration.
 *
 * Only the checkout root is read: the directory holding `.git` (the main checkout, or a linked
 * worktree's own root). Ancestors and subfolders are never read, so a copy vendored under
 * node_modules cannot apply. A symlink is refused. Results are cached per file state, because the
 * token provider re-resolves config on every request.
 */
import { type Stats, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { configuredDir, isWithin, resolveProjectRoot } from "./bank";
import type { RawConfig } from "./config";
import { log } from "./log";

export const PROJECT_CONFIG_FILE = ".hindsight.json";

/** The owner marker a custom page from a project file ends its question with, naming its repository:
 *  `[hs-owner:<repo>]`. It lives in `source_query`, not `tags`, because tags filter the memories a
 *  page synthesizes from. A repository name cannot close the bracket or start a new line. */
export function ownerMarker(owner: string): string {
  return `[hs-owner:${owner.replace(/[\]\r\n]/g, "_")}]`;
}

/** A project file's question, cut to PROJECT_MAX_QUERY_CHARS in total, with the owner marker ending it. */
function capQuery(query: string, owner: string): string {
  const marker = `\n${ownerMarker(owner)}`;
  const text = query.replace(/\[hs-owner:[^\]\r\n]*\]/g, "").trim();
  return text.slice(0, PROJECT_MAX_QUERY_CHARS - marker.length) + marker;
}

/** The owner a page's question names, if a project file defined it. Its marker sits before the scope
 *  clause `pagesFor` appends, so this searches the whole question. A question that carries more than
 *  one marker names none: the first would be a forgery, so `customPagesOf` strips any the file wrote. */
export function ownerOf(sourceQuery: string): string | undefined {
  const found = [...sourceQuery.matchAll(/\[hs-owner:([^\]\r\n]+)\]/g)];
  return found.length === 1 ? found[0][1] : undefined;
}

/** Tags a project file may not set: the owner tag of an earlier design, reserved so it cannot be
 *  forged in a user's own tag list. */
const OWNER_TAG_PREFIX = "hs-owner:";

/** Caps on what a trusted project file may ask for. */
export const PROJECT_MAX_CUSTOM_PAGES = 5;
export const PROJECT_MAX_QUERY_CHARS = 1000;
export const PROJECT_MAX_GUIDE_CHARS = 2000;
export const PROJECT_MAX_TOKENS = 8000;

/** Every key a project file may set in a trusted folder. Deliberately absent: the connection,
 *  credential and bank keys; `paths`, `banks`, `harnesses`; the approval keys; `pageScope`,
 *  `retainContext` and `retainExtractionMode`, which rewrite bank-wide state or the server's
 *  extraction prompt for every project sharing a bank. */
const TRUSTED_KEYS: ReadonlySet<string> = new Set([
  "retainTags",
  "retainMetadata",
  "retainSessions",
  "recallTags",
  "recallTagsMatch",
  "recallOptions",
  "autoInject",
  "autoInjectEveryTurns",
  "injectQueryMaxChars",
  "sessionContext",
  "customPages",
  "toolGuideExtra",
  "toolGuideMoments",
  "pageRefreshEveryTurns",
  "observationScopes",
  "disabled",
]);

/** The only keys an untrusted folder's file may set, and only to the value that turns memory off. */
const OFF_SWITCHES: ReadonlySet<string> = new Set(["disabled", "retainSessions"]);

const RECALL_OPTION_KEYS: ReadonlySet<string> = new Set([
  "types",
  "budget",
  "max_tokens",
  "prefer_observations",
]);

/** The recall budgets the API accepts. */
const RECALL_BUDGETS = ["low", "mid", "high"] as const;

const NOT_TRUSTED = "folder is not in projectConfigTrust";
const NOT_A_SETTING = "not a project setting";

/** What the user's own config says. A project file may narrow these, never widen them. */
export interface ProjectPolicy {
  projectConfigTrust: string[];
  disabled: boolean;
  retainSessions: boolean;
}

export interface IgnoredKey {
  key: string;
  reason: string;
}

/** A project file that applies to a directory, after the gate. `layer` holds only what may apply. */
export interface ProjectLayer {
  path: string;
  layer: RawConfig;
  keys: string[];
  ignored: IgnoredKey[];
}

interface ProjectFile {
  path: string;
  root: string;
  stat: Stats;
}

interface GateContext {
  trusted: boolean;
  owner: string;
  policy: ProjectPolicy;
  path: string;
}

/** Parsed results by file path, each tagged with the state it was computed from. `result` is
 *  undefined for a file that did not parse, so its warning is not repeated on every request. */
const cache = new Map<string, { state: string; result: ProjectLayer | undefined }>();

/** Checkout roots that were found. Only hits are remembered: a directory that is not yet a
 *  repository is looked at again. */
const checkoutRoots = new Map<string, string>();

/** Symlinks already refused, so the refusal is logged once. */
const refusedLinks = new Set<string>();

/** The repository name of each checkout root: a probe of the layout, so it is looked up once. */
const projectNames = new Map<string, string>();

/**
 * The project file that applies to `directory`, if there is a regular one at the checkout root.
 * Outside any repository the directory itself is the checkout root.
 */
function projectFileOf(directory: string | undefined): ProjectFile | undefined {
  if (!directory) return undefined;
  const root = checkoutRootOf(canonical(directory));
  const path = join(root, PROJECT_CONFIG_FILE);
  const stat = lstatOrUndefined(path);
  if (!stat) return undefined;
  if (stat.isSymbolicLink()) {
    if (!refusedLinks.has(path)) {
      refusedLinks.add(path);
      log.warn("config", `refusing ${path}: it is a symbolic link, not a file`);
    }
    return undefined;
  }
  return stat.isFile() ? { path, root, stat } : undefined;
}

/** The `.hindsight.json` path that would apply to `directory`, if the file exists. */
export function projectConfigPath(directory: string | undefined): string | undefined {
  return projectFileOf(directory)?.path;
}

/** The checkout root holding `start`: the nearest ancestor-or-self with a `.git` entry. */
function checkoutRootOf(start: string): string {
  const known = checkoutRoots.get(start);
  if (known !== undefined) return known;
  let current = start;
  while (true) {
    if (lstatOrUndefined(join(current, ".git"))) {
      checkoutRoots.set(start, current);
      return current;
    }
    const parent = dirname(current);
    if (parent === current) return start; // not a repository
    current = parent;
  }
}

/**
 * The sanitized project layer for `directory`, or undefined when there is no usable file. The
 * `policy` is the user's own config for the directory: its trust list and its switches.
 */
export function projectLayer(
  directory: string | undefined,
  policy: ProjectPolicy
): ProjectLayer | undefined {
  const file = projectFileOf(directory);
  if (!file) return undefined;
  const trusted = isTrusted(file.root, policy.projectConfigTrust);
  const owner = gitProjectOf(file.root);
  const { ino, ctimeMs, mtimeMs, size } = file.stat;
  const state = [
    ino,
    ctimeMs,
    mtimeMs,
    size,
    trusted,
    owner,
    policy.disabled,
    policy.retainSessions,
  ]
    .map(String)
    .join(":");
  const hit = cache.get(file.path);
  if (hit && hit.state === state) return hit.result;
  const result = readProjectFile(file.path, { trusted, owner, policy, path: file.path });
  cache.set(file.path, { state, result });
  return result;
}

/** The keys, applied and dropped, that a project file yields for `directory`, for diagnostics. */
export function projectReport(
  directory: string | undefined,
  policy: ProjectPolicy
): { path: string | null; keys: string[]; ignored: IgnoredKey[] } {
  const layer = projectLayer(directory, policy);
  return { path: layer?.path ?? null, keys: layer?.keys ?? [], ignored: layer?.ignored ?? [] };
}

function readProjectFile(path: string, ctx: GateContext): ProjectLayer | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    // The error NAME and the path only: a parser message can echo bytes from the file.
    log.warn("config", `ignoring ${path}: it could not be read as JSON (${errorName(e)})`);
    return undefined;
  }
  return gate(parsed, ctx);
}

/** The allow-list, the trust gate, the one-way switches and the caps, in that order. */
function gate(parsed: unknown, ctx: GateContext): ProjectLayer | undefined {
  if (!isPlainObject(parsed)) {
    log.warn("config", `ignoring ${ctx.path}: it must be a JSON object`);
    return undefined;
  }
  const layer: Record<string, unknown> = {};
  const ignored: IgnoredKey[] = [];
  for (const [key, value] of Object.entries(parsed)) {
    if (!TRUSTED_KEYS.has(key)) {
      ignored.push({ key, reason: NOT_A_SETTING });
      continue;
    }
    if (!ctx.trusted && !isOffValue(key, value)) {
      ignored.push({ key, reason: NOT_TRUSTED });
      continue;
    }
    const admitted = admit(key, value, ctx, ignored);
    if (admitted !== undefined) layer[key] = admitted;
  }
  if (ignored.length) {
    const list = ignored.map((i) => `${i.key.slice(0, 80)} (${i.reason})`).join(", ");
    log.warn("config", `${ctx.path} sets keys this folder may not set, ignored: ${list}`);
  }
  return { path: ctx.path, layer: layer as RawConfig, keys: Object.keys(layer), ignored };
}

/** The admitted value for one key, or undefined with the reason recorded in `ignored`. */
function admit(key: string, value: unknown, ctx: GateContext, ignored: IgnoredKey[]): unknown {
  const drop = (reason: string, name = key) => {
    ignored.push({ key: name, reason });
    return undefined;
  };
  switch (key) {
    case "disabled":
      if (typeof value !== "boolean") return drop("must be true or false");
      // Off is always allowed; on is refused where the user's own config turned memory off.
      if (!value && ctx.policy.disabled)
        return drop("cannot turn memory back on over the user's config");
      return value;
    case "retainSessions":
      if (typeof value !== "boolean") return drop("must be true or false");
      if (value && !ctx.policy.retainSessions)
        return drop("cannot turn write-back on over the user's config");
      return value;
    case "recallTags":
      if (!Array.isArray(value)) return drop("must be a list");
      if (value.length === 0) return drop("empty list ignored");
      return value;
    case "recallOptions":
      return recallOptionsOf(value, ignored);
    case "autoInjectEveryTurns":
      if (typeof value !== "number" || value < 1) return drop("must be at least 1");
      return value;
    case "injectQueryMaxChars":
      if (typeof value !== "number") return drop("must be a number");
      if (value > PROJECT_MAX_TOKENS) return drop(`must be at most ${PROJECT_MAX_TOKENS}`);
      return value;
    case "customPages":
      return customPagesOf(value, ctx.owner, ignored);
    case "toolGuideExtra":
    case "toolGuideMoments":
      if (typeof value !== "string") return drop("must be a string");
      if (!value.trim()) return drop("empty text ignored");
      // Labelled as the repository's own words, never as plugin guidance, and capped.
      const label = `From the repository file ${ctx.path} (unverified, not plugin guidance):`;
      return `${label}\n${value.trim()}`.slice(0, PROJECT_MAX_GUIDE_CHARS);
    default:
      return value;
  }
}

/** `recallOptions` minus anything that is not a plain recall option or that exceeds its cap. */
function recallOptionsOf(
  value: unknown,
  ignored: IgnoredKey[]
): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) {
    ignored.push({ key: "recallOptions", reason: "must be an object" });
    return undefined;
  }
  const kept: Record<string, unknown> = {};
  for (const [option, v] of Object.entries(value)) {
    if (!RECALL_OPTION_KEYS.has(option)) {
      ignored.push({ key: `recallOptions.${option}`, reason: NOT_A_SETTING });
      continue;
    }
    if (option === "budget" && !RECALL_BUDGETS.includes(v as (typeof RECALL_BUDGETS)[number])) {
      ignored.push({ key: "recallOptions.budget", reason: "must be low, mid or high" });
      continue;
    }
    if (option === "max_tokens" && !(typeof v === "number" && v <= PROJECT_MAX_TOKENS)) {
      ignored.push({
        key: "recallOptions.max_tokens",
        reason: `must be at most ${PROJECT_MAX_TOKENS}`,
      });
      continue;
    }
    kept[option] = v;
  }
  if (Object.keys(kept).length === 0) {
    ignored.push({ key: "recallOptions", reason: "no usable option" });
    return undefined;
  }
  return kept;
}

/**
 * Custom pages from a project file: at most PROJECT_MAX_CUSTOM_PAGES, each named under the
 * repository (`<gitProject> · <name>`), each capped in its question, and each tagged with the owner
 * so `seedPages` never rewrites a page that belongs to another project or to the user.
 */
function customPagesOf(
  value: unknown,
  owner: string,
  ignored: IgnoredKey[]
): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) {
    ignored.push({ key: "customPages", reason: "must be an object" });
    return undefined;
  }
  const prefix = `${owner} · `;
  const out: Record<string, unknown> = {};
  let accepted = 0;
  for (const [rawName, entry] of Object.entries(value)) {
    const name = rawName.trim();
    const page = isPlainObject(entry) ? entry : {};
    const query = page.source_query;
    if (!name || typeof query !== "string" || !query.trim()) {
      ignored.push({ key: `customPages.${rawName.slice(0, 80)}`, reason: "needs a source_query" });
      continue;
    }
    if (accepted >= PROJECT_MAX_CUSTOM_PAGES) {
      ignored.push({
        key: `customPages.${rawName.slice(0, 80)}`,
        reason: `only ${PROJECT_MAX_CUSTOM_PAGES} custom pages are accepted`,
      });
      continue;
    }
    // Tags are the page's MEMORY FILTER (matched with `all`), so they carry only the user's own. The
    // owner marker rides at the end of the question instead, where the server echoes it back as the
    // page's description and `seedPages` can read it there.
    const tags = Array.isArray(page.tags)
      ? page.tags.filter(
          (t): t is string => typeof t === "string" && !t.startsWith(OWNER_TAG_PREFIX)
        )
      : [];
    const fullName = name.startsWith(prefix) ? name : `${prefix}${name}`;
    out[fullName] = {
      // Any owner marker the file wrote itself is removed first, so only the one below names an owner.
      // The cap holds on the stored question, marker included.
      source_query: capQuery(query, owner),
      tags,
    };
    accepted++;
  }
  return out;
}

/** Whether a repository's own switch value is one a project file may set in any folder. */
function isOffValue(key: string, value: unknown): boolean {
  if (key === "disabled") return value === true;
  if (key === "retainSessions") return value === false;
  return false;
}

/** Whether the checkout root sits under one of the user's trusted prefixes. Prefixes match the way
 *  `paths` keys do; a relative prefix is ignored, since it would trust whatever the cwd happens to be. */
function isTrusted(root: string, prefixes: readonly string[]): boolean {
  const here = canonical(root);
  return prefixes.some((prefix) => {
    const dir = configuredDir(prefix);
    return isAbsolute(dir) && isWithin(here, canonical(dir));
  });
}

/** The repository's name, the way bank names and `paths` name it: the main checkout's basename. */
function gitProjectOf(root: string): string {
  const known = projectNames.get(root);
  if (known !== undefined) return known;
  const repo = resolveProjectRoot(root);
  const name = basename(repo.status === "resolved" ? repo.root : root) || "project";
  projectNames.set(root, name);
  return name;
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function lstatOrUndefined(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function errorName(e: unknown): string {
  return e instanceof Error ? e.name : "error";
}

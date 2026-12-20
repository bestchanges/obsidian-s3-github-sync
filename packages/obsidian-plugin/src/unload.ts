import { canonicalKey } from "@vault-sync/core";

/**
 * Unload rules — which folders this device keeps in the cloud only (Unload Design.md §3, §9).
 *
 * The syntax is borrowed from `.gitignore`, restricted to folders:
 *
 *     # comment
 *     health/diary          ← unload this folder (trailing "/" optional)
 *     wiki/                 ← unload wiki/…
 *     !wiki/питание         ← …but keep this subfolder on the device
 *     diary/*\/attachments   ← `*` matches one path segment, `**` any number of them
 *
 * Semantics, and where they deliberately differ from git:
 * - **Last matching rule wins**, exactly like git — so an exception has to come after the rule it
 *   carves out of.
 * - Every pattern is **anchored at the vault root** (as if it started with `/` in git). An unanchored
 *   `attachments` meaning "any folder called attachments anywhere" is a foot-gun when the effect is
 *   deleting local copies, so it isn't offered.
 * - Unlike git, **a `!` rule can re-include a folder inside an unloaded parent** — git cannot
 *   re-include a file whose parent directory is excluded, because it never descends into it. We
 *   evaluate every path against every rule, so `wiki/` + `!wiki/питание` does what it says.
 * - Matching is by node identity (case-insensitive, NFC — `canonicalKey`), the same identity the
 *   protocol uses, so `Archive/` and `archive/` are one rule.
 * - A rule names a folder, so it matches the paths *inside* it, never a file of the same name.
 */
export interface UnloadRule {
  /** the rule as written, minus the `!` and surrounding slashes (for display / editing) */
  folder: string;
  /** true for a `!` exception: paths inside stay on the device */
  keep: boolean;
  /** compiled matcher over canonical paths: true when the path lies inside the folder */
  test: (canonicalPath: string) => boolean;
}

/** Trim a folder reference to the canonical written form: no leading `./` or `/`, no trailing `/`. */
export function normalizeFolder(folder: string): string {
  return folder.trim().replace(/^\.?\/+/, "").replace(/\/+$/, "");
}

function escapeRegex(s: string): string {
  return s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
}

/** Compile one folder pattern to a "path is inside it" test. `**` → any number of segments,
 * `*` → within one segment. Without wildcards this is a plain prefix check. */
function compile(folder: string): (p: string) => boolean {
  const canon = canonicalKey(folder);
  if (!canon.includes("*")) {
    const prefix = canon + "/";
    return (p) => p.startsWith(prefix);
  }
  const body = canon
    .split("/")
    .map((seg) => (seg === "**" ? "\u0000" : escapeRegex(seg).replace(/\*/g, "[^/]*")))
    .join("/")
    // `**` as a whole segment spans zero or more segments, including its slash.
    .replace(/\u0000\//g, "(?:[^/]+/)*")
    .replace(/\/\u0000/g, "(?:/[^/]+)*")
    .replace(/\u0000/g, ".*");
  const re = new RegExp(`^${body}/`);
  return (p) => re.test(p);
}

/** Parse the stored lines. Blank lines and `#` comments are ignored; a rule naming the vault root
 * (empty after trimming) is dropped — unloading the whole vault is not a folder operation. */
export function parseUnloadRules(lines: readonly string[]): UnloadRule[] {
  const rules: UnloadRule[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const keep = line.startsWith("!");
    const folder = normalizeFolder(keep ? line.slice(1) : line);
    if (!folder || folder === "**") continue;
    rules.push({ folder, keep, test: compile(folder) });
  }
  return rules;
}

/** Is `path` unloaded on this device? Last matching rule wins; no match ⇒ loaded. */
export function isUnloadedBy(rules: readonly UnloadRule[], path: string): boolean {
  if (rules.length === 0) return false;
  const p = canonicalKey(path);
  for (let i = rules.length - 1; i >= 0; i--) {
    if (rules[i].test(p)) return !rules[i].keep;
  }
  return false;
}

/** Would a file directly inside `folder` be unloaded? (A folder's own state.) */
export function isFolderUnloaded(rules: readonly UnloadRule[], folder: string): boolean {
  return isUnloadedBy(rules, `${normalizeFolder(folder)}/\u0001`);
}

/**
 * Set a whole folder subtree to one state — what the folder menu's **Unload** / **Load** do.
 *
 * Acting on a folder is about the folder as a whole, so rules strictly *inside* it are dropped
 * (they would otherwise silently override the click), and so is an earlier rule for the folder
 * itself. Then a rule is appended only if the result still differs from what was asked — e.g.
 * Load on `wiki/питание` inside an unloaded `wiki/` appends `!wiki/питание`, while Load on `wiki`
 * itself just removes the `wiki` line. Appending (never inserting) keeps "last match wins" meaning
 * "the most recent click wins". Wildcard rules are left alone: they are hand-written and may cover
 * far more than this folder.
 */
export function setFolderUnloaded(lines: readonly string[], folder: string, unload: boolean): string[] {
  const target = normalizeFolder(folder);
  const key = canonicalKey(target);
  const inside = key + "/";
  const out = lines.filter((raw) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return true;
    const f = canonicalKey(normalizeFolder(line.startsWith("!") ? line.slice(1) : line));
    if (f.includes("*")) return true;
    return f !== key && !f.startsWith(inside);
  });
  if (isFolderUnloaded(parseUnloadRules(out), target) !== unload) {
    out.push(unload ? target : `!${target}`);
  }
  return out;
}

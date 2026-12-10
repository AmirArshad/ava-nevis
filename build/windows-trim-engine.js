'use strict';

/**
 * Case-insensitive prune-rule engine for Windows and Microsoft Store payloads.
 *
 * Same rule shape as build/linux-python-trim.js (`{ label, dir, names | pattern }`),
 * generalised for NTFS semantics: directory segments and entry names match
 * without regard to case (`Lib` vs `lib`, `.PDB` vs `.pdb`), and rules can
 * also match recursively. The Linux module keeps its own exact-case engine:
 * moving it here would change the Linux `linuxPythonTrim` manifest fingerprint
 * and force a Linux re-stage for no behavior change.
 *
 * Rule fields:
 * - `label`: category name used in logs and verifier messages.
 * - `dir`: POSIX path relative to the trimmed root ('' for the root itself).
 * - `names` (compared lowercase) or `pattern` (a RegExp; give it the `i` flag).
 * - `kind`: 'any' (default), 'file' or 'directory'.
 * - `recursive`: when true, match at any depth below `dir` without descending
 *   into a matched directory; otherwise match direct children of `dir` only.
 *
 * Every helper is deterministic (sorted listings) and never follows symlinks.
 */

const fs = require('fs');
const path = require('path');
const { measureTreeBytes } = require('./linux-python-trim');

const RULE_KINDS = new Set(['any', 'file', 'directory']);

function lstatOrNull(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      return null;
    }
    throw error;
  }
}

function splitRelativePath(relativePath) {
  return String(relativePath || '').split(/[\\/]+/).filter(Boolean);
}

function toPosix(relativePath) {
  return splitRelativePath(relativePath).join('/');
}

function ruleKind(rule) {
  const kind = rule.kind || 'any';
  if (!RULE_KINDS.has(kind)) {
    throw new Error(`Unknown trim rule kind for "${rule.label}": ${kind}`);
  }
  return kind;
}

function validateRule(rule) {
  if (!rule || typeof rule.label !== 'string' || typeof rule.dir !== 'string') {
    throw new Error('Trim rules need a string label and dir.');
  }
  if (Boolean(rule.names) === Boolean(rule.pattern)) {
    throw new Error(`Trim rule "${rule.label}" needs exactly one of names or pattern.`);
  }
  if (rule.pattern && !rule.pattern.flags.includes('i')) {
    throw new Error(`Trim rule "${rule.label}" pattern must be case-insensitive (/i).`);
  }
  ruleKind(rule);
  return rule;
}

/** Freeze a rule list after validating every rule. */
function defineTrimRules(rules) {
  return Object.freeze(rules.map((rule) => Object.freeze({
    ...validateRule(rule),
    ...(rule.names ? { names: Object.freeze(rule.names.map((name) => name.toLowerCase())) } : {}),
  })));
}

function nameMatches(rule, name) {
  return rule.names ? rule.names.includes(name.toLowerCase()) : rule.pattern.test(name);
}

function kindMatches(rule, isDirectory) {
  const kind = ruleKind(rule);
  return kind === 'any' || (kind === 'directory') === isDirectory;
}

/**
 * Every real directory under `rootDir` whose path matches `relDir` segment by
 * segment, ignoring case. On a case-sensitive host both `Lib` and `lib` match.
 */
function resolveDirectoriesCaseInsensitive(rootDir, relDir) {
  const rootStat = lstatOrNull(rootDir);
  if (!rootStat || !rootStat.isDirectory()) {
    return [];
  }
  let current = [rootDir];
  for (const segment of splitRelativePath(relDir)) {
    const wanted = segment.toLowerCase();
    const next = [];
    for (const dirPath of current) {
      for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name.toLowerCase() === wanted) {
          next.push(path.join(dirPath, entry.name));
        }
      }
    }
    current = next.sort();
    if (current.length === 0) {
      break;
    }
  }
  return current;
}

function listRuleMatches(rootDir, rule) {
  const matches = [];
  for (const baseDir of resolveDirectoriesCaseInsensitive(rootDir, rule.dir)) {
    const stack = [baseDir];
    while (stack.length > 0) {
      const current = stack.pop();
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const fullPath = path.join(current, entry.name);
        const isDirectory = entry.isDirectory();
        if (nameMatches(rule, entry.name) && kindMatches(rule, isDirectory)) {
          matches.push(fullPath);
        } else if (rule.recursive && isDirectory) {
          stack.push(fullPath);
        }
      }
    }
  }
  return matches.sort();
}

/**
 * Every prunable path currently present, grouped by rule. A path nested in an
 * earlier category's match is attributed to that earlier category only.
 */
function listPrunablePaths(rootDir, rules) {
  const categories = rules.map((rule) => ({ label: rule.label, paths: listRuleMatches(rootDir, rule) }));
  const claimed = [];
  for (const category of categories) {
    category.paths = category.paths.filter(
      (candidate) => !claimed.some((parent) => candidate === parent || candidate.startsWith(parent + path.sep)),
    );
    claimed.push(...category.paths);
  }
  return categories;
}

/** Remove every prunable path. Returns per-category removed POSIX paths and apparent bytes. */
function prunePaths(rootDir, rules) {
  const summary = [];
  for (const category of listPrunablePaths(rootDir, rules)) {
    let bytes = 0;
    const removed = [];
    for (const target of category.paths) {
      if (!lstatOrNull(target)) {
        continue;
      }
      bytes += measureTreeBytes(target);
      fs.rmSync(target, { recursive: true, force: true });
      removed.push(toPosix(path.relative(rootDir, target)));
    }
    summary.push({ label: category.label, removed, bytes });
  }
  return summary;
}

/**
 * Label of the first rule that covers a regular-file path relative to the
 * trimmed root (POSIX or Windows separators, any case), or null. This is the
 * archive-entry view of `listPrunablePaths` for verifiers that only see file
 * paths, such as MSIX zip entries.
 */
function matchPrunableFilePath(relativeFilePath, rules) {
  const segments = splitRelativePath(relativeFilePath);
  if (segments.length === 0) {
    return null;
  }
  const lowerSegments = segments.map((segment) => segment.toLowerCase());
  for (const rule of rules) {
    const dirSegments = splitRelativePath(rule.dir).map((segment) => segment.toLowerCase());
    if (lowerSegments.length <= dirSegments.length
      || dirSegments.some((segment, index) => lowerSegments[index] !== segment)) {
      continue;
    }
    const rest = segments.slice(dirSegments.length);
    const kind = ruleKind(rule);
    // rest[i] is a directory for every i < rest.length - 1; the last is the file.
    const candidates = rule.recursive ? rest.map((name, index) => ({ name, index })) : [{ name: rest[0], index: 0 }];
    const hit = candidates.some(({ name, index }) => {
      const isDirectory = index < rest.length - 1;
      return (kind === 'any' || (kind === 'directory') === isDirectory) && nameMatches(rule, name);
    });
    if (hit) {
      return rule.label;
    }
  }
  return null;
}

/** Verifier view: one message per prunable path still present (empty when the trims hold). */
function findPrunableViolations(rootDir, rules) {
  const violations = [];
  for (const category of listPrunablePaths(rootDir, rules)) {
    for (const target of category.paths) {
      violations.push(`${category.label} still present: ${toPosix(path.relative(rootDir, target))}`);
    }
  }
  return violations;
}

/** Required paths (case-insensitive) that are missing under `rootDir`. */
function findMissingRequiredPaths(rootDir, requiredPaths) {
  const missing = [];
  for (const relPath of requiredPaths) {
    const segments = splitRelativePath(relPath);
    const parents = resolveDirectoriesCaseInsensitive(rootDir, segments.slice(0, -1).join('/'));
    const leaf = segments.at(-1).toLowerCase();
    const found = parents.some((parent) => fs.readdirSync(parent).some((name) => name.toLowerCase() === leaf));
    if (!found) {
      missing.push(relPath);
    }
  }
  return missing;
}

module.exports = {
  defineTrimRules,
  findMissingRequiredPaths,
  findPrunableViolations,
  listPrunablePaths,
  matchPrunableFilePath,
  prunePaths,
  resolveDirectoriesCaseInsensitive,
  toPosix,
};

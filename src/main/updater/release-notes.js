'use strict';

/**
 * Reads the notes of a release (docs/releases/README.md describes their layout) for the update panel.
 * The release build and the app both use it, so the text in latest*.yml and the text of GitHub give the same notes.
 * Everything here stays text. The page shows it only through its sanitiser.
 */

const SYSTEM_NAMES = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' };
const MAX_POINTS = 8;
/** GitHub takes 125,000 characters at most. */
const MAX_INPUT_CHARS = 200_000;
const MAX_SUMMARY_CHARS = 4_000;
const MAX_CHANGES_CHARS = 60_000;
const REST_ON_GITHUB = 'The rest is on GitHub.';

const HEADING = /^(#{1,6})\s+(.*?)\s*$/;
const BULLET = /^(\s*)[-*+]\s+(?:\*\*(Windows|macOS|Linux):\*\*)?/i;

/** The feed of GitHub gives its text as HTML. Its headings are all that is needed to find the right part. */
function readHtmlHeadings(text) {
  if (!text.startsWith('<')) return text;
  return text.replace(/<h([1-6])[^>\n]{0,300}>([^\n]{0,300}?)<\/h\1>/gi, (_all, level, title) => (
    `\n\n${'#'.repeat(Number(level))} ${title.replace(/<[^>]*>/g, '').replace(/&(?:#39|#x27|rsquo);/gi, "'")}\n\n`
  ));
}

function toLines(text) {
  return readHtmlHeadings(String(text || '').slice(0, MAX_INPUT_CHARS).replace(/\r\n?/g, '\n').trim()).split('\n');
}

/** The lines under the first heading of this name, up to the next one of the same or a higher level. Null without it. */
function readSection(lines, title) {
  const start = lines.findIndex((line) => title.test(HEADING.exec(line)?.[2] || ''));
  if (start === -1) return null;
  const level = HEADING.exec(lines[start])[1].length;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => (HEADING.exec(line)?.[1].length ?? Infinity) <= level);
  return end === -1 ? rest : rest.slice(0, end);
}

/** Leaves out headings with nothing under them. */
function dropEmptyHeadings(lines) {
  const kept = [];
  let levelBelow = 0;
  let hasText = false;
  for (const line of lines.toReversed()) {
    const level = HEADING.exec(line)?.[1].length;
    if (level && !hasText && levelBelow <= level) continue;
    if (level) [levelBelow, hasText] = [level, false];
    else if (line.trim()) hasText = true;
    kept.push(line);
  }
  return kept.reverse();
}

/** Without the points of the other systems, and what belongs to them: the lines and points indented under one. */
function keepForSystem(lines, systemName) {
  let skippedIndent = -1;
  let afterBlank = false;
  const kept = lines.filter((line) => {
    const bullet = BULLET.exec(line);
    const indent = line.search(/\S/);
    if (HEADING.test(line) || ((bullet || afterBlank) && indent !== -1 && indent <= skippedIndent)) skippedIndent = -1;
    afterBlank = indent === -1;
    if (skippedIndent === -1 && bullet?.[2] && bullet[2].toLowerCase() !== systemName.toLowerCase()) skippedIndent = bullet[1].length;
    return skippedIndent === -1;
  });
  return dropEmptyHeadings(kept);
}

/** Cuts a long text after a whole point or paragraph, and says where the rest is. */
function limit(text, maxChars) {
  const trimmed = text.replace(/\n{3,}/g, '\n\n').trim();
  if (trimmed.length <= maxChars) return trimmed;
  const start = trimmed.slice(0, maxChars);
  const end = [...start.matchAll(/\n(?=\s*\n|[-*+]\s|<li)/g)].at(-1)?.index ?? maxChars;
  return `${dropEmptyHeadings(start.slice(0, end).split('\n')).join('\n').trim()}\n\n${REST_ON_GITHUB}`;
}

/** Each point on one line. */
function readPoints(lines) {
  const points = [];
  for (const line of lines) {
    if (/^[-*+]\s+\S/.test(line)) points.push(line.replace(/^[-*+]\s+/, '').trim());
    else if (line.trim() && points.length) points[points.length - 1] += ` ${line.trim()}`;
  }
  return points;
}

/** The rows of the table under "Repair": part, system and size of the download. `hasRuler` is false without `|---|`. */
function readRepairTable(lines) {
  const rows = lines.filter((line) => line.trim().startsWith('|'))
    .map((line) => line.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim()));
  const ruler = rows.findIndex((cells) => cells.every((cell) => /^:?-+:?$/.test(cell)));
  const repairs = rows.slice(ruler + 1).map(([part = '', system = '', size = '']) => ({ part, system, size }));
  return { repairs, hasRuler: rows.length === 0 || ruler !== -1 };
}

const isSystem = (name, systemName) => name.toLowerCase() === systemName.toLowerCase();

function readLayout(text) {
  const lines = toLines(text);
  return {
    lines,
    inShort: readSection(lines, /^in short$/i),
    ...readRepairTable(readSection(lines, /^repair$/i) || []),
    changes: readSection(lines, /^all changes$/i) || [],
  };
}

/**
 * The notes for one system: `summary` is shown at once, `changes` behind "Show all changes". Both are short Markdown,
 * and `summary` has no `#` headings, because the update window up to v0.5.5 shows it as it is.
 * An older layout gives what follows "What's New", and any other text its beginning. Null without text.
 */
function readReleaseNotes(text, platform) {
  const systemName = SYSTEM_NAMES[platform] || '';
  const { lines, inShort, repairs, changes } = readLayout(text);
  const points = readPoints(keepForSystem(inShort || [], systemName)).slice(0, MAX_POINTS);
  if (!points.length) {
    const older = readSection(lines, /^what['’]s new\b/i) || inShort || lines;
    const summary = limit(keepForSystem(older, systemName).join('\n'), MAX_SUMMARY_CHARS);
    return summary ? { summary, changes: null } : null;
  }
  const parts = ['**In short**', points.map((point) => `- ${point}`).join('\n')];
  const ownRepairs = repairs.filter(({ system }) => isSystem(system, systemName));
  if (ownRepairs.length) {
    parts.push(`**Repair needed after updating (${systemName})**`);
    parts.push(ownRepairs.map(({ part, size }) => `- ${[part, size].filter(Boolean).join(' · ')}`).join('\n'));
  }
  return {
    summary: parts.join('\n\n'),
    changes: limit(keepForSystem(changes, systemName).join('\n'), MAX_CHANGES_CHARS) || null,
  };
}

/** Why a release may not be built with these notes. Empty when it may. */
function findReleaseNotesProblems(text) {
  const { inShort, repairs, hasRuler } = readLayout(text);
  if (!inShort) return ['There is no "## In short".'];
  const problems = [];
  const count = readPoints(inShort).length;
  if (count > MAX_POINTS) problems.push(`"In short" has ${count} points. ${MAX_POINTS} are allowed.`);
  for (const systemName of Object.values(SYSTEM_NAMES)) {
    if (!readPoints(keepForSystem(inShort, systemName)).length) problems.push(`"In short" has no point for ${systemName}.`);
  }
  if (!hasRuler) return [...problems, 'The table under "## Repair" has no line |---|---|---| below its header.'];
  // Such a row would be shown on no system.
  for (const { part, system } of repairs) {
    if (!Object.values(SYSTEM_NAMES).some((name) => isSystem(system, name))) {
      problems.push(`The Repair row "${part}" names no single system (Windows, macOS or Linux), but "${system}".`);
    }
  }
  return problems;
}

/** What an update file says about its release, as electron-builder writes it and electron-updater reads it. */
function toUpdateFileInfo({ summary, changes }) {
  return { releaseNotes: summary, ...(changes ? { vendor: { allChanges: changes } } : {}) };
}

/**
 * The notes of an update the app found, from an update file or from a release of GitHub. `releaseNotes` is one text,
 * or a list with the newest version first: then that one is shown and the older ones stand behind "Show all changes".
 */
function readUpdateNotes({ releaseNotes, vendor } = {}, platform) {
  if (Array.isArray(releaseNotes)) {
    const versions = releaseNotes
      .map((entry) => ({ version: String(entry?.version || '').replace(/^v/, ''), notes: readUpdateNotes({ releaseNotes: entry?.note ?? entry }, platform) }))
      .filter(({ notes }) => notes.summary);
    if (!versions.length) return { summary: null, changes: null };
    const [newest, ...older] = versions;
    const changes = [newest.notes.changes, ...older.map(({ version, notes }) => `### ${version || 'Earlier'}\n\n${notes.summary}`)];
    return { summary: newest.notes.summary, changes: limit(changes.filter(Boolean).join('\n\n'), MAX_CHANGES_CHARS) || null };
  }
  const notes = typeof releaseNotes === 'string' ? readReleaseNotes(releaseNotes, platform) : null;
  if (!notes) return { summary: null, changes: null };
  const allChanges = typeof vendor?.allChanges === 'string' ? limit(vendor.allChanges, MAX_CHANGES_CHARS) : null;
  return { summary: notes.summary, changes: notes.changes || allChanges || null };
}

module.exports = { findReleaseNotesProblems, readReleaseNotes, readUpdateNotes, toUpdateFileInfo };

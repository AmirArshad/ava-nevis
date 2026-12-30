# Release notes

One file for each version: `vX.Y.Z.md`. GitHub shows all of it. The app shows three parts of it, in the update panel at the bottom left.

```md
# AvaNevis vX.Y.Z

An introduction. Only on GitHub.

## In short

- One point for each highlight, 1 to 8 in all.
- **Windows:** a point for one system starts with its name: Windows, macOS or Linux.

## Repair

| Part | System | Download |
|---|---|---|
| Summaries & Chat | Windows | 656 MB |
| Summaries & Chat | Linux | 672 MB |

## All changes

### Recording

- What changed, with as many points and headings as needed.

## Installation

Installers, upgrading and known limits. Only on GitHub.
```

- **In short** is what everyone sees first. Each system needs at least one point. The update window up to `v0.5.5` shows this part and the Repairs, and nothing else.
- **Repair** has one row for each part and system. Leave the section out when nothing needs a Repair.
- **All changes** stands behind "Show all changes".
- The app leaves out the points of other systems, in both lists. It shows links as text.
- Someone who skips versions sees only the notes of the newest one.

`node scripts/update-notes.js` checks the file of the version in `package.json` and prints what each system will show. A tagged release stops when "In short" is missing, empty or longer than 8 points. Other builds go on and only say so.

Notes up to `v0.5.5` have an older layout. Of these the app shows the beginning of "What's New".

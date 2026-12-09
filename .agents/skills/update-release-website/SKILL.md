---
name: update-release-website
description: Use when preparing or publishing a new public AvaNevis app release or syncing avanevis.com to a published release. Update website downloads, privacy disclosures, features, model catalog, and metadata as part of the release.
---

# Update the AvaNevis release website

## Prepare with the app release

1. Open the separate website checkout, normally `../ava-nevis-landing` from the app root. If it is elsewhere, locate it by its `CNAME` for `avanevis.com` or obtain the checkout location. Read its `AGENTS.md` and `.agents/skills/brand-avanevis/SKILL.md` before editing. Check Git status in both repos and preserve unrelated work.
2. Confirm the target tag against `package.json`, `docs/releases/<tag>.md`, and the release commit. Compare that commit with the previous public release advertised by the site. Use the code and contracts at the target release, including when the app checkout has moved on.
3. Prepare copy and test changes while release builds run. Keep the public site on the previous release until the new GitHub release is public and its installers and notices are verified. Report missing evidence or assets and resume once available. A draft or prerelease must not replace the stable download choices.

## Review and update the site

Focus on the surfaces affected by the target release; skip unchanged sections once verified.

- **Downloads and compatibility.** Use the exact tagged GitHub release. Get each published installer name, URL, byte size and SHA-256 from release asset metadata (`gh api repos/AmirArshad/ava-nevis/releases/tags/<tag>`, then the assets endpoint if paginated). If an asset has no SHA-256 digest, hash the downloaded release file. Derive the displayed size in MiB from the byte count. Check the Windows EXE, macOS DMG and alternate ZIP, and Linux AppImage, pacman package and experimental DEB against the published asset set. Verify OS versions, architecture, Linux support tiers, signing and notarisation status, install and upgrade steps, bundled runtime, initial model download size, and the versioned release notes, install guides and third-party notices. Use the packaging contract, release build evidence and compatibility guides for the target tag.
- **Features and examples.** Check capture sources and recovery, imports and exports, transcript timestamps and search, speakers and tags, summaries and Chat. Verify feature names, permission prompts, settings, workflows, citations and limitations against the shipped app. Update affected screenshots, alt text and matching text examples together. Use synthetic recordings and transcripts.
- **Models and hardware.** Check `docs/development/LOCAL_AI_MODEL_CATALOG.md`, `src/ai-addon-state.js`, `src/main/transcription-engine-catalog.js`, `src/summary-language-policy.js` and the local AI contract. Review transcription defaults and alternatives, speaker identification engines and tokens, Summaries & Chat model IDs, families, counts and output languages, per-platform availability, optional downloads, GPU and storage requirements, and offline behaviour. Keep the model table, proof counts, FAQ and crawler summaries in agreement.
- **Privacy.** Review `privacy.html`, the homepage privacy section and FAQ against the target release's local AI, recording and persistence contracts and actual network and storage behaviour. Check what stays local, storage and deletion (including imports, exports and uninstall), permission requests, token handling, model and runtime download hosts, update checks, request metadata, telemetry and uploads. Verify site-specific cookie, analytics and third-party request claims against the website. Update policy text and applicability when behaviour changes, with the policy date and JSON-LD `dateModified` in sync. Keep the effective date for a policy that still applies unchanged.
- **Repeated facts.** Search for the previous version, asset names and changed claims throughout the site. Update `index.html` (hero and closing CTAs, cards, footer, visible FAQ, metadata and JSON-LD), platform CTA labels and notes in `main.js`, versioned links in `privacy.html` and `404.html`, `llms.txt`, `llms-full.txt`, package and lockfile versions, and release-specific assertions in `tests/site.test.mjs`. Keep FAQPage JSON-LD word for word with the visible FAQ. Keep canonicals, social metadata and the sitemap accurate, and use real `lastmod` dates for modified pages. Review crawler routes if pages move.
- **House style.** Reuse existing sections, components, tokens, typography, spacing, breakpoints and controls. Keep copy short and factual, with sentence-case headings, British spelling, and the site's existing product terminology and voice. Follow the site's banned-word and punctuation rules. Keep content accessible without JavaScript and assets self-hosted.

## Verify and deliver

Run `npm test` and `npm run check:responsive` in the website checkout. Inspect the affected sections at mobile and desktop sizes. Exercise download destinations, platform-specific calls to action, checksum copy controls and changed navigation. Verify versioned links resolve to the intended public release assets and that displayed checksums match those assets.

Keep website changes separate from the app release commit. Stage, commit, push or deploy website changes only as authorised for the release and follow the website's publication instructions. After an authorised deploy, check the live homepage, privacy page and release links on `avanevis.com`. Report the target release, what was verified and any publication work still pending.

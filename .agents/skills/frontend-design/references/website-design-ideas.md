# Website Design Reference Ideas

Optional aesthetic and layout reference for greenfield websites or explicit full-page redesigns. For existing AvaNevis product UI, follow `.agents/skills/frontend-design/SKILL.md` first — none of these website heuristics override the existing design system, accessibility, or user brief.

Strong web design commits to an unmistakable visual point of view, opens with a first screen tailored to the page's true purpose, and lets **typography, proportion, color, imagery, and motion** carry the experience rather than decorative UI chrome.

## 1. Commit to a Tailored Visual Direction

- **Honor explicit style requests; otherwise derive the aesthetic from the subject:**
  - When the user asks for a specific look, mood, era, or level of restraint (such as minimalist, brutalist, funky, or editorial), lean into it wholeheartedly.
  - When the aesthetic is open, draw palette, contrast, and layout rhythm from the subject's real materials, environment, and audience rather than generic category reflexes.
  - Explore colors beyond default beige/terracotta or dark slate + neon purple unless the brief calls for them.
- **Navigation & purposeful color:**
  - Keep desktop navigation on a single compact line, giving the brand title/wordmark stronger visual presence than menu links.
  - When starting fresh, define clean theme tokens (`:root` CSS variables) for page background, subtle secondary surface, primary text, muted text (WCAG AA `4.5:1` contrast), and one deliberate accent. Reserve extra status colors for genuine semantic state.
- **Typography discipline:**
  - Prefer at most 2 font families; use `font-variant-numeric: tabular-nums` for aligned numbers rather than adding a 3rd monospace font (unless building a code/terminal tool).
  - Keep a tight, consistent body type scale (typically 3 body steps below hero/brand display type), differentiating subheadings and labels via weight, family, and color.
  - Keep body paragraphs and lists at the same body scale, use sentence case for UI labels, keep body prose `<= 65ch`, and tighten display tracking (`-0.02em` to `-0.05em`).

## 2. Match the Opening Screen to the Format

- **Skip a hero banner when immediacy is the point:** News front pages, blogs, dashboards, consoles, documentation, search/directory indexes, and utility tools should open directly into live content or workspace rather than behind a `100vh` marketing banner.
- **When a page calls for a hero:** Avoid the generic `50/50` split template; let the headline and lead visual command the viewport width, center, or depth. Keep hero supporting copy concise with one clear primary action rather than a cluttered stat/KPI strip.
- **Expressive hero typography:** Any kinetic or stylized display type must render visibly and legibly at rest (never stuck at `opacity: 0`) and honor `prefers-reduced-motion`.
- **Sustain craft below the fold:** Vary pacing across sections rather than dropping into repetitive generic card rows.

## 3. Art-Directed Imagery & Calibrated Motion

- **Custom visuals:** Skip decorative photos inside dense workspaces. Where imagery earns its place and an image-generation tool is available, save assets inside the project with relative paths matching container aspect ratios; otherwise craft clean inline SVGs, CSS/Canvas visuals, or use user-supplied assets. Never guess external image URLs or hardcode machine-local paths.
- **Scroll & UI motion:** Keep scrolling native and immediate on utility tools, docs, and data views. Keep interactive transitions brisk (`140ms-240ms`, ease-out on `transform`/`opacity`/`clip-path`, avoiding `transition: all`), avoid idle bobbing loops, and honor `@media (prefers-reduced-motion: reduce)`.

## 4. UI & Copy Patterns to Avoid on Marketing/Content Pages

- Avoid decorative pre-heading eyebrows, non-interactive chips/badges, and hero spec strips when plain typographic hierarchy communicates the metadata more cleanly.
- Avoid button walls (prefer one primary CTA per content section and native selection controls like tabs/radios/toggles/selects for mode choices) and avoid nested bordered card-in-card cages.
- Avoid decorative numbering (`01`, `02`, Roman numerals) unless steps are a genuine sequence, and omit synthetic `"LIVE"`/`"SCROLL"` cues.
- Write direct, benefit-led customer-facing copy without filler adjectives or fourth-wall commentary; preserve user-supplied text verbatim.

## 5. Visual Verification (When Applicable)

When browser or screenshot tools are available and appropriate for a website task, inspect the rendered desktop and mobile (`390x844`) views for navigation fit, contrast, hierarchy, and overflow, applying fixes in a focused pass.

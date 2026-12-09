---
name: frontend-design
description: Design and build polished interfaces tailored to the brief. Use when creating or redesigning interfaces, covering layout, color, typography, imagery, and motion.
metadata:
  license: Complete terms in LICENSE.txt
  author: Google Gemini
  origin: gemini-original
  version: "1.0.0"
---

# Frontend Design

> Adapted from Google Gemini's gemini-frontend-design skill, with guidance from the previous project skill. Follow the user's brief, repository contracts, privacy rules, and available tools. Do not fetch external fonts or assets, generate imagery, or start a server unless appropriate and permitted for the task. Visual inspection is subject to the environment's tool rules.

## Existing product UI comes first

For AvaNevis, inspect the relevant existing UI and styles before editing. Reuse its components, spacing, typography, colors, interaction patterns, copy and accessibility conventions. Keep changes within the requested scope; do not introduce a new visual direction or redesign existing screens unless the user asks. Solve the user's task within the established design system, including for new features.

The website-oriented sections and checklist below are optional ideas, not requirements for existing product UI. Their absolute wording, numeric limits, examples and prohibitions do not override this section, the brief, accessibility, or established patterns. Apply hero, navigation, imagery and page-wide rules only when appropriate to the actual surface and scope. Do not change unrelated UI to satisfy a checklist. For a new or explicitly redesigned surface, choose relevant ideas deliberately rather than applying them mechanically.

## Design judgment and craft

- Use restraint: match complexity to the existing design or requested direction, and remove decoration that does not help people understand or use the interface.
- Make structure meaningful. Labels, dividers, badges, numbering and other devices should communicate real content or state; use them when appropriate rather than banning them categorically.
- Write from the user's perspective. Name controls by their actions, keep terminology consistent across actions and feedback, explain errors and how to resolve them, and make empty states actionable.
- Preserve visible keyboard focus, usable contrast, responsive behavior where applicable, and reduced-motion preferences. Check CSS specificity and interactions with existing selectors to avoid unintended overrides.
- For a genuinely new visual direction, consider the subject, audience, layout, typography and palette together; critique the result against the brief before and during implementation. Keep iteration proportionate to the task.

## Website reference ideas

For greenfield websites or explicit full-page redesigns, load `references/website-design-ideas.md` on demand for optional visual direction, hero, imagery, motion, and marketing-copy heuristics. Do not load or apply those website rules mechanically to existing AvaNevis Electron product UI.

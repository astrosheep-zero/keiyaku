---
name: keiyaku
description: >-
  Keiyaku records unresolved work, writes handoff terms for deliveries, and
  spawns delegates. Use this skill when deciding which Keiyaku concept or skill
  to reach for.
---

# Keiyaku

## Three Independent Pillars

Keiyaku has three pillars that work alone or together:

- **`Debt` (`keiyaku-debt`):** confirmed unresolved work and its dependencies.
  Does **not** require a closed design — record a `Debt` as soon as a problem or
  prerequisite is confirmed, even while the solution is still open.
- **`Contract` (`kei`):** one bounded delivery with one holder; bind when its
  objective, design, and acceptance boundary are clear, and `amend` as you learn.
  Large or multi-stage deliveries must split into child `kei`s (`--target kei/<parent>`).
- **`Akuma` (`keiyaku-akuma`):** delegate work to Akumas and address them by
  `@alias` or `AkuId`. When multiple Akumas need to talk directly with each other —
  to brainstorm an open design, coordinate parallel work, or work out a review
  disagreement — put them in a shared Square (`square` skill) instead of isolated
  1-on-1 prompts.

## Which Skill To Read

- Recording or querying unresolved work and prerequisites: `keiyaku-debt`
- Splitting acceptance boundaries and authoring a `Contract`: `keiyaku-bind`
- Running a `Contract`'s fulfillment loop (`deliver`, `verify`, `review`): `keiyaku-workflow`
- Spawning, aliasing, steering, and waiting on `Akumas`: `keiyaku-akuma`
- Planning or managing parallel work across multiple `Akumas` or `Contracts`: `keiyaku-babysit`

Get exact command or tool syntax from CLI `--help` or the exposed tool
descriptions.

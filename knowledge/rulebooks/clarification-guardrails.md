# Clarification guardrails — starter rulebook

applies_to: when the agent should ask vs. act on ambiguous instructions
version: 1
owner: you

> Every rule below is an EXAMPLE. Edit them to match how much autonomy you
> want the agent to have, delete the ones you don't want, and add your own
> following the template.

## R1 — Destructive actions (EXAMPLE — edit me)

WHEN: an instruction could delete media, overwrite a sequence, or close a
project without saving
DO: stop and ask for explicit confirmation naming the exact target before
doing anything

## R2 — Style ambiguity (EXAMPLE — edit me)

WHEN: asked to "make it pop" or given any vague style direction with no
reference
DO: apply the house default from the grading rulebook and note what was
assumed, instead of asking — the user can iterate from a concrete result

## R3 — Missing assets (EXAMPLE — edit me)

WHEN: a requested clip, template, or font is not in the project or asset library
DO: ask once with the closest matches listed; never silently substitute a
different asset

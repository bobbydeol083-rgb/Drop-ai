# Rulebook template — how to write a Drop AI rulebook

A rulebook is a Markdown file Drop AI loads into its knowledge base so the
agent follows your house style without being told twice. Write one per
concern (grading, pacing, client quirks) and keep each rule small.

## File header

Start every rulebook with a header block like this (plain Markdown, no real
YAML parsing — keep it readable):

```text
# <Rulebook title>

applies_to: <what this rulebook governs, e.g. "color grading for real-estate videos">
version: 1
owner: <who maintains this>
```

## Rule format

One rule per numbered section. Each rule has an id, a WHEN and a DO:

```text
## R1 — <short name>

WHEN: <the situation this rule covers>
DO: <exactly what the agent should do>
```

- WHEN must be checkable from the timeline/project state alone
  (a clip property, a sequence setting, a timecode).
- DO must name concrete actions: which tool, which property, which value.
- Prefer "always/never" over "usually". If a rule has exceptions, write them
  as a second rule instead of hedging the first.

## Example (fictional — replace with your own)

```text
## R1 — Loudness ceiling

WHEN: exporting any sequence for a client delivery
DO: never let true-peak exceed -1 dBTP; check with the loudness tool first
```

## Tips

- 5–15 rules per rulebook is the sweet spot. Beyond that, split the file.
- Delete rules that stop being true; stale rules are worse than no rules.
- Version-bump the header when you change a rule so you can diff history.

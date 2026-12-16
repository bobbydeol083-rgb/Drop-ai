# Drop AI adjustment-layer donor project — FOLLOW-UP (Phase C step 12)

## Status: not yet built — and deliberately not faked

No donor `.prproj` ships in this repo. A Premiere project file is a
binary asset that can only be made inside Premiere Pro; this VM has no
Premiere and no Windows, so generating a plausible-looking `.prproj`
here would be a fake, and a fake donor would break zoom/stack
placement on a real build in confusing ways. The appliers
(`__dropai.applyZooms`, `__dropai.applyEffectStack`) therefore work
today on a **caller-supplied adjustment-layer clip**: pass
`adjustmentClipName` (an item already in the project) instead of
`donorPath`, and placement + Transform keyframing proceed exactly as
with a donor.

## How to build the real donor (5 minutes in Premiere)

1. Open Premiere Pro. Create a new project, e.g.
   `DropAI-Donor.prproj`, with a sequence at 1920x1080 (the donor
   frame; larger sequences get a computed cover scale at apply time).
2. In the Project panel: New Item > Adjustment Layer. Accept the
   default 1920x1080 size and name it exactly `Adjustment Layer`.
3. Save the project. That file is Drop AI's own donor — it contains
   nothing but an empty adjustment layer; no other product's project,
   preset, or asset is involved.
4. Pass its absolute path as `donorPath` to `zooms_apply` /
   `effect_stack_apply` / `intro_apply`. The JSX imports the project
   (reuse-if-imported) and resolves the layer **by name**
   (`Adjustment Layer`, or `adjustmentClipName` when given) — it never
   assumes the imported file's item is the layer.

## What is verified vs pending

- Verified here (contract tests): donor resolution by name after
  import, dedicated-track placement, wipe-then-re-add, Transform
  keyframe writes through the component-param writer, cover scale,
  and dedupe on re-apply — all against mocked Premiere globals.
- Pending boss-machine validation: that a real donor built as above
  imports and yields a placeable adjustment-layer item, that the
  Transform Scale keyframes land and play back as a punch-in, and
  that the QE effect-name lookup finds `Transform` on the boss's
  (localised) build. Until then, donor-based zooms/stacks are
  contract-tested only, exactly like every other Phase C JSX method.

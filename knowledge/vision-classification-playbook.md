# Vision Classification Playbook — Reference Style DNA

**Purpose:** When you (the LLM) classify reference video thumbnails via `reference_get_thumbnails`, follow this playbook. Use ONLY the fixed label sets — never free prose — so DNA stays consistent regardless of which model (Claude / ChatGPT / Gemini) performs the classification.

**Workflow:**
1. Call `reference_get_dna` to see shot count and vision-layer placeholders.
2. Call `reference_get_thumbnails` (10 at a time) to SEE the shots.
3. Classify each shot per the label sets below.
4. Call `reference_update_vision_labels` with your labels. They persist in the `.drop` bundle.

---

## 1. Framing (per shot)

Look at the thumbnail. Classify the dominant framing:

- `wide` — establishing shot, full environment visible, subject small in frame
- `medium` — waist-up to knees-up, typical talking-head / interview framing
- `close-up` — head and shoulders, face fills significant frame area
- `extreme-close-up` — eyes, mouth, hands, or object detail filling the frame

**Rule:** If torn between two, pick the tighter one. Talking-head YouTube = usually `medium` or `close-up`.

## 2. B-roll (per shot)

- `a-roll` — the primary speaker/subject addressing camera; the "spine" of the video
- `b-roll` — everything else: overlay footage, cutaways, product shots, stock, graphics

**Description (for b-roll only):** One short phrase describing what's shown: `"city skyline at dusk"`, `"3D chess pieces"`, `"phone screen with chat UI"`, `"grid of real estate photos"`. Max 200 chars. Be concrete, not interpretive.

## 3. Effects (per shot, array — can be multiple)

Check for each; use `none` only when truly clean:

- `rgb-split` — chromatic aberration, color channels visibly offset
- `shake` — frame appears displaced/blurred from camera shake effect (not natural motion)
- `grain` — visible film grain / noise overlay
- `light-leak` — light bloom bleeding from frame edges
- `glow` — neon / bloom on subjects or text
- `flash-frame` — single overexposed frame (transition punch)
- `none` — clean, no detectable effects

**Rule:** Only label what you can actually SEE. When uncertain, omit rather than guess.

## 4. Caption style (whole video, one spec)

Look at frames where text overlays appear. Describe:

- `position`: `bottom-center` | `middle-center` | `top-center` (+ notes like "lower third")
- `textColor`: approximate hex or name (`#ffffff`, "white")
- `highlightColor`: color of emphasized words (`#ff6b00`, "orange")
- `highlightLogic`: WHICH words get highlighted and why — e.g. "nouns and verbs carrying the point", "numbers and contrast words", "every 3rd-4th word for rhythm"
- `animation`: `pop` (scale-up entrance) | `slide` (rises from below) | `typewriter` (character reveal) | `fade` | `none`
- `wordsPerLine`: max words visible per line (usually 3-5 for kinetic captions)
- `fontApprox`: closest description — e.g. "heavy grotesque sans, 900 weight", "condensed bold sans"

## 5. Transitions (refined, per cut)

For cuts where the local heuristic said `dissolve` or `cut` but you SEE something more specific in the frame buffer:

- `whip-pan` — directional motion blur across the cut
- `glitch` — digital artifacts, RGB split, frame tearing at the cut
- `zoom-in` / `zoom-out` — scale punch through the cut
- `flash` — white/black frame punch
- Keep the local classification when you agree with it.

---

## Anti-patterns

- **Don't narrate.** `"shotIndex": 3, "label": "close-up"` — not "this appears to be a close-up shot of the speaker."
- **Don't hedge in labels.** Uncertainty goes in your chat reply, not in the DNA.
- **Don't invent.** If a thumbnail is too dark/blurry to classify, skip that shot.
- **Batch efficiently.** 10 thumbnails per `reference_get_thumbnails` call, then one `reference_update_vision_labels` call covering all of them.

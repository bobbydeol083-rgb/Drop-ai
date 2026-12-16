// Drop AI — Phase D decision workflow, pure logic (roadmap §9.2 steps 14–17).
// Copyright by Dork Industry.
//
// LOCAL ONLY, NO MODEL CALL: Drop AI never calls a cloud model here.
// Step 14 (Creator): this module builds the decision prompt inputs for the
// USER'S OWN LLM client (e.g. Claude Desktop) and validates a returned
// cut plan in Drop AI's own format. The decision itself is the user's
// LLM's work; Drop AI only validates it and feeds it to the Phase B
// preview/apply core. Step 15 (Chat Edit) flips named spans in a plan.
// Step 16 (Highlights) selects spans with Drop AI's own stated rules.
// Step 17 (Workflows) orchestrates the canonical chain with persistence
// and resume. Nothing here touches Premiere; the MCP tools in
// phase-d-tools.js do the relay calls, reusing roughcut_preview/apply
// machinery (never a separate apply path).
//
// Cut-plan format (Drop AI's own, as in edit-tools.js): { scope,
// inPointSec, segments: [{ id, startMs, endMs, action: 'cut'|'keep',
// text? }], protectedRanges: [{ startMs, endMs }] }. Segment `text`
// is optional transcript text, used only for chat-edit matching.

import fs from 'node:fs';
import path from 'node:path';

// ---------------------------------------------------------------------------
// Step 14 — Creator templates and tones (Drop AI's OWN definitions).
// These are local, testable cut-rule hints. They are NOT another tool's
// server IDs or rules, which were not recovered and are not invented.
// ---------------------------------------------------------------------------

export const CREATOR_TEMPLATES = [
  {
    id: 'dropai-talking-head',
    label: 'Talking head',
    rules: [
      'Keep only the strongest take of each repeated point; cut earlier, weaker retakes.',
      'Cut filler words, false starts, and long pauses that add no meaning.',
      'Keep the hook intact: do not cut the opening statement.',
    ],
  },
  {
    id: 'dropai-vlog',
    label: 'Vlog',
    rules: [
      'Keep moments that move the story forward; cut dead time between moments.',
      'Keep the strongest take of each repeated point; cut the rest.',
      'Keep natural reactions; cut rambling that repeats the same point.',
    ],
  },
  {
    id: 'dropai-podcast',
    label: 'Podcast',
    rules: [
      'Keep complete answers; cut interruptions that go nowhere and long digressions.',
      'Keep the strongest take of each repeated point; cut retakes.',
      'Do not cut a speaker mid-sentence to save time.',
    ],
  },
  {
    id: 'dropai-tutorial',
    label: 'Tutorial',
    rules: [
      'Keep every step of the procedure in order; never cut a step to save time.',
      'Cut repeated explanations of the same step, keeping the clearest one.',
      'Cut filler words and long pauses between steps.',
    ],
  },
  {
    id: 'dropai-reel',
    label: 'Short reel',
    rules: [
      'Keep only the punchiest lines; cut everything that does not earn its seconds.',
      'Keep the hook intact and keep the payoff; cut the middle ramble.',
      'Prefer short, complete sentences over long explanations.',
    ],
  },
];

export const CREATOR_TONES = [
  {
    id: 'dropai-casual',
    label: 'Casual',
    rules: ['Keep the speaker\'s natural voice; do not over-tighten into a robotic read.'],
  },
  {
    id: 'dropai-educational',
    label: 'Educational',
    rules: ['Favour clarity over brevity: keep an explanation if cutting it would confuse a new viewer.'],
  },
  {
    id: 'dropai-fast-paced',
    label: 'Fast-paced',
    rules: ['Cut aggressively: short pauses and slow sentences go unless they carry meaning.'],
  },
  {
    id: 'dropai-cinematic',
    label: 'Cinematic',
    rules: ['Keep breathing room around emotional beats; do not cut a pause that lands a point.'],
  },
  {
    id: 'dropai-professional',
    label: 'Professional',
    rules: ['Cut hesitation and repetition; keep a polished, confident delivery throughout.'],
  },
];

export function findTemplate(templateId) {
  return CREATOR_TEMPLATES.find((t) => t.id === templateId) || null;
}

export function findTone(toneId) {
  return CREATOR_TONES.find((t) => t.id === toneId) || null;
}

/** Group timeline words into utterances (gap > 0.8 s starts a new one). */
export function wordsToUtterances(words) {
  const sorted = [...words].sort((a, b) => a.start - b.start);
  const out = [];
  for (const w of sorted) {
    const last = out[out.length - 1];
    if (last && w.start - last.endMs / 1000 <= 0.8) {
      last.text += ` ${w.text}`;
      last.endMs = Math.round(w.end * 1000);
    } else {
      out.push({ startMs: Math.round(w.start * 1000), endMs: Math.round(w.end * 1000), text: w.text });
    }
  }
  return out;
}

/**
 * Build the decision prompt inputs for the user's own LLM.
 * Returns { prompt, template, tone, reviewMode, context, utterances }.
 * Drop AI makes NO model call here — the caller hands `prompt` to their
 * LLM client, which returns a cut plan for creator_plan_validate/preview.
 */
export function buildCreatorPrompt({ words = [], clips = [], brief = '', templateId = null, toneId = null, reviewMode = 'pause' } = {}) {
  const template = templateId ? findTemplate(templateId) : null;
  if (templateId && !template) {
    throw new Error(`unknown creator template "${templateId}" — want one of ${CREATOR_TEMPLATES.map((t) => t.id).join(', ')}`);
  }
  const tone = toneId ? findTone(toneId) : null;
  if (toneId && !tone) {
    throw new Error(`unknown creator tone "${toneId}" — want one of ${CREATOR_TONES.map((t) => t.id).join(', ')}`);
  }
  if (reviewMode !== 'pause' && reviewMode !== 'auto') {
    throw new Error(`reviewMode must be "pause" or "auto", got "${reviewMode}"`);
  }
  const utterances = wordsToUtterances(words);
  const durationMs = words.length > 0
    ? Math.round(Math.max(...words.map((w) => w.end)) * 1000)
    : 0;
  const lines = [];
  lines.push('You are editing a talking-head video. Return ONLY a JSON cut plan, no other text.');
  lines.push('');
  if (brief) lines.push(`Creator brief: ${brief}`);
  if (template) {
    lines.push(`Template (${template.label}) cut rules:`);
    for (const r of template.rules) lines.push(`- ${r}`);
  }
  if (tone) {
    lines.push(`Tone (${tone.label}):`);
    for (const r of tone.rules) lines.push(`- ${r}`);
  }
  lines.push('General rules:');
  lines.push('- Every segment needs id, startMs, endMs, action ("cut" or "keep").');
  lines.push('- Segments must be sorted by startMs, must not overlap, and must cover the timeline without gaps where possible.');
  lines.push('- At least one segment must be "cut"; a plan with zero cuts is invalid.');
  lines.push('- Never cut a protected range (listed below, if any).');
  lines.push('');
  lines.push('Transcript utterances (startMs-endMs: text):');
  for (const u of utterances) lines.push(`${u.startMs}-${u.endMs}: ${u.text}`);
  if (clips.length > 0) {
    lines.push('');
    lines.push('Clips:');
    for (const c of clips) lines.push(`- ${c.name || c.mediaPath || 'clip'} (startSec ${c.startSec ?? 0}, durationSec ${c.durationSec ?? '?'})`);
  }
  lines.push('');
  lines.push('Return the plan in Drop AI format: {"scope":"full","segments":[{"id":"seg-0","startMs":0,"endMs":5000,"action":"keep"}]}');
  return {
    prompt: lines.join('\n'),
    template: template ? { id: template.id, label: template.label } : null,
    tone: tone ? { id: tone.id, label: tone.label } : null,
    reviewMode,
    context: {
      wordCount: words.length,
      utteranceCount: utterances.length,
      clipCount: clips.length,
      durationMs,
      brief: brief || null,
    },
    utterances,
    // Explicit honesty marker: no model was called to produce this.
    decidedBy: 'user-llm (not Drop AI — Drop AI built only the prompt inputs)',
  };
}

/**
 * Validate a returned cut plan in Drop AI's own format.
 * Returns { ok, errors, warnings, plan, cutCount, keepCount, cutMs, keepMs }.
 * Errors are hard (preview must refuse); warnings are advisory (e.g.
 * uncovered timeline ranges — the preview core treats unlisted ranges
 * as untouched, so a gap is not silently deleted).
 */
export function validateCutPlan(plan, { protectedRanges = [] } = {}) {
  const errors = [];
  const warnings = [];
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) {
    return { ok: false, errors: ['cut plan must be an object'], warnings, plan: null };
  }
  const scope = plan.scope || 'full';
  if (scope !== 'full' && scope !== 'in-out') errors.push(`scope must be "full" or "in-out", got "${scope}"`);
  const segments = plan.segments;
  if (!Array.isArray(segments) || segments.length === 0) {
    errors.push('cut plan needs at least one segment');
    return { ok: false, errors, warnings, plan: null };
  }
  const seen = new Set();
  let prevEnd = null;
  let cutCount = 0;
  let keepCount = 0;
  let cutMs = 0;
  let keepMs = 0;
  const normalized = { scope, inPointSec: plan.inPointSec ?? 0, segments: [], protectedRanges: plan.protectedRanges || [] };
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i];
    if (!s || typeof s.id !== 'string' || s.id.length === 0) errors.push(`segment ${i} needs a non-empty id`);
    else if (seen.has(s.id)) errors.push(`duplicate segment id "${s.id}"`);
    else seen.add(s.id);
    if (!Number.isFinite(s.startMs) || s.startMs < 0) errors.push(`segment ${s?.id ?? i} has an invalid startMs`);
    if (!Number.isFinite(s.endMs) || s.endMs <= s.startMs) errors.push(`segment ${s?.id ?? i} needs endMs > startMs`);
    if (s.action !== 'cut' && s.action !== 'keep') errors.push(`segment ${s?.id ?? i} action must be "cut" or "keep"`);
    if (prevEnd !== null && Number.isFinite(s.startMs) && s.startMs < prevEnd) {
      errors.push(`segment ${s?.id ?? i} overlaps the previous segment`);
    }
    if (prevEnd !== null && Number.isFinite(s.startMs) && s.startMs > prevEnd) {
      warnings.push(`timeline gap ${prevEnd}-${s.startMs}ms is not covered by any segment (left untouched)`);
    }
    if (Number.isFinite(s.startMs) && Number.isFinite(s.endMs) && s.endMs > s.startMs) {
      prevEnd = s.endMs;
      if (s.action === 'cut') { cutCount += 1; cutMs += s.endMs - s.startMs; }
      if (s.action === 'keep') { keepCount += 1; keepMs += s.endMs - s.startMs; }
    }
    normalized.segments.push({ id: s.id, startMs: s.startMs, endMs: s.endMs, action: s.action, ...(typeof s.text === 'string' ? { text: s.text } : {}) });
  }
  if (cutCount === 0) errors.push('zero-change: plan cuts nothing (a plan with zero cuts is an error, never a silent success)');
  const protectedList = [...(plan.protectedRanges || []), ...protectedRanges];
  for (const pr of protectedList) {
    if (!Number.isFinite(pr.startMs) || !Number.isFinite(pr.endMs) || pr.endMs <= pr.startMs) {
      errors.push('protected range needs startMs < endMs');
      continue;
    }
    for (const s of segments) {
      if (s.action === 'cut' && s.startMs < pr.endMs && pr.startMs < s.endMs) {
        errors.push(`cut segment "${s.id}" overlaps protected range ${pr.startMs}-${pr.endMs}ms`);
      }
    }
  }
  normalized.protectedRanges = protectedList;
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    plan: normalized,
    cutCount,
    keepCount,
    cutMs,
    keepMs,
  };
}

// ---------------------------------------------------------------------------
// Step 15 — Chat Edit: flip named spans in a plan (pure, no timeline write).
// Supported instructions name a span: by segment id, by quoted text, or
// by a distinctive phrase from the segment's transcript text. Anything
// else (no match, ambiguous match, unsupported verb) throws and changes
// nothing — the caller must not call preview before this succeeds.
// ---------------------------------------------------------------------------

// Order matters: flip/toggle are checked before keep/cut, so "flip cut-2"
// flips the span named cut-2 instead of re-cutting it.
const CHAT_VERBS = [
  { verb: 'flip', to: 'flip' },
  { verb: 'toggle', to: 'flip' },
  { verb: 'keep', to: 'keep' },
  { verb: 'restore', to: 'keep' },
  { verb: 'un-cut', to: 'keep' },
  { verb: 'uncut', to: 'keep' },
  { verb: 'cut', to: 'cut' },
  { verb: 'remove', to: 'cut' },
  { verb: 'delete', to: 'cut' },
];

function parseChatInstruction(instruction) {
  if (typeof instruction !== 'string' || instruction.trim().length === 0) {
    throw new Error('chat instruction must be a non-empty string');
  }
  const lower = instruction.toLowerCase();
  let matched = null;
  for (const v of CHAT_VERBS) {
    if (new RegExp(`\\b${v.verb.replace('-', '\\-')}\\b`).test(lower)) { matched = v; break; }
  }
  if (!matched) {
    throw new Error(`unsupported chat instruction "${instruction}" — name a span to keep, cut, or flip (e.g. "keep cut-2")`);
  }
  return matched;
}

function findChatTargets(plan, instruction) {
  const lower = instruction.toLowerCase();
  if (/\ball\b|\beverything\b/.test(lower)) return [...plan.segments];
  // Exact segment id, matched on word boundaries (a substring match
  // would let e.g. "cut pricing" falsely match a segment id "c").
  for (const s of plan.segments) {
    const escaped = s.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`\\b${escaped}\\b`).test(lower)) return [s];
  }
  // Quoted text.
  const quoted = instruction.match(/"([^"]+)"|'([^']+)'/);
  if (quoted) {
    const phrase = (quoted[1] || quoted[2]).toLowerCase();
    const hits = plan.segments.filter((s) => (s.text || '').toLowerCase().includes(phrase));
    return hits;
  }
  // Distinctive phrase: words after the verb, minus filler words.
  const verb = parseChatInstruction(instruction).verb;
  const after = lower.split(new RegExp(`\\b${verb.replace('-', '\\-')}\\b`))[1] || '';
  const filler = new Set(['the', 'that', 'this', 'span', 'segment', 'part', 'section', 'bit', 'please', 'a', 'an', 'about']);
  const phraseWords = after.replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w && !filler.has(w));
  if (phraseWords.length === 0) return [];
  return plan.segments.filter((s) => {
    const text = (s.text || '').toLowerCase();
    return phraseWords.every((w) => text.includes(w));
  });
}

export function applyChatEdit(plan, instruction) {
  const checked = validateCutPlan(plan);
  if (!checked.ok) {
    throw new Error(`cannot chat-edit an invalid plan: ${checked.errors.join('; ')}`);
  }
  const { to } = parseChatInstruction(instruction);
  const targets = findChatTargets(plan, instruction);
  if (targets.length === 0) {
    throw new Error(`chat edit had no effect: no span matches "${instruction}" — timeline unchanged`);
  }
  if (targets.length > 1 && !/\ball\b|\beverything\b/.test(instruction.toLowerCase())) {
    throw new Error(`chat edit is ambiguous: "${instruction}" matches ${targets.length} spans (${targets.map((s) => s.id).join(', ')}) — name one span`);
  }
  const changed = [];
  const segments = plan.segments.map((s) => {
    const hit = targets.find((t) => t.id === s.id);
    if (!hit) return s;
    const next = to === 'flip' ? (s.action === 'cut' ? 'keep' : 'cut') : to;
    if (next === s.action) return s; // already in the requested state: no change for this span
    changed.push({ id: s.id, from: s.action, to: next });
    return { ...s, action: next };
  });
  if (changed.length === 0) {
    throw new Error(`chat edit had no effect: "${instruction}" names spans already in that state — timeline unchanged`);
  }
  const revised = { ...plan, segments };
  const rechecked = validateCutPlan(revised);
  if (!rechecked.ok) {
    throw new Error(`chat edit would produce an invalid plan: ${rechecked.errors.join('; ')}`);
  }
  // Note: a revised plan with zero cuts is already rejected above by
  // validateCutPlan (zero-change is an error), so no second check is needed.
  return { plan: revised, changed, instruction };
}

// ---------------------------------------------------------------------------
// Step 16 — Highlights: Drop AI's OWN local selection rules (stated here).
// Rule set (v1, local only — no server selection is claimed):
//  * Split the transcript into sentences (terminal punctuation, or a
//    >1.5 s word gap, or 25 words, whichever comes first).
//  * A sentence is a highlight candidate when it scores >= 3 AND lasts
//    3–30 s, where score = +3 per emphasis word, +2 for '!', +1 for '?',
//    +1 for ideal length (8–25 words), -2 when under 4 or over 30 words.
//  * Rank by score (desc), then start time; cap at maxHighlights; return
//    in timeline order. Plain statements with no emphasis never qualify,
//    however long — that is what makes the hand-picked test meaningful.
// ---------------------------------------------------------------------------

export const HIGHLIGHT_EMPHASIS_WORDS = [
  'secret', 'mistake', 'never', 'always', 'free', 'best', 'worst',
  'warning', 'exactly', 'proven', 'stop', 'shocking', 'guaranteed',
];

export function transcriptToSentences(words) {
  const sorted = [...words].sort((a, b) => a.start - b.start);
  const sentences = [];
  let cur = [];
  const flush = () => {
    if (cur.length === 0) return;
    sentences.push({
      text: cur.map((w) => w.text).join(' '),
      startMs: Math.round(cur[0].start * 1000),
      endMs: Math.round(cur[cur.length - 1].end * 1000),
      wordCount: cur.length,
    });
    cur = [];
  };
  for (const w of sorted) {
    const prev = cur[cur.length - 1];
    if (prev && (w.start - prev.end > 1.5 || cur.length >= 25)) flush();
    cur.push(w);
    if (/[.!?]$/.test(w.text)) flush();
  }
  flush();
  return sentences;
}

export function scoreSentence(sentence) {
  const lower = sentence.text.toLowerCase();
  const emphasis = HIGHLIGHT_EMPHASIS_WORDS.filter((w) => new RegExp(`\\b${w}\\b`).test(lower));
  let score = emphasis.length * 3;
  const reasons = emphasis.map((w) => `emphasis:${w}`);
  if (/!$/.test(sentence.text.trim())) { score += 2; reasons.push('exclamation'); }
  if (/\?$/.test(sentence.text.trim())) { score += 1; reasons.push('question'); }
  if (sentence.wordCount >= 8 && sentence.wordCount <= 25) { score += 1; reasons.push('ideal-length'); }
  else if (sentence.wordCount < 4 || sentence.wordCount > 30) { score -= 2; reasons.push('off-length'); }
  return { score, reasons };
}

export function selectHighlights(words, { maxHighlights = 5 } = {}) {
  if (!Array.isArray(words) || words.length === 0) {
    throw new Error('highlights need transcript words — transcribe first or pass words directly');
  }
  const sentences = transcriptToSentences(words);
  const scored = sentences.map((s, i) => {
    const { score, reasons } = scoreSentence(s);
    return { ...s, id: `hl-${i}`, score, reasons, durationMs: s.endMs - s.startMs };
  });
  const candidates = scored.filter((s) => s.score >= 3 && s.durationMs >= 3000 && s.durationMs <= 30000);
  candidates.sort((a, b) => b.score - a.score || a.startMs - b.startMs);
  const picked = candidates.slice(0, Math.max(1, maxHighlights)).sort((a, b) => a.startMs - b.startMs);
  return {
    sentences: scored,
    highlights: picked.map((p) => ({ id: p.id, startMs: p.startMs, endMs: p.endMs, text: p.text, score: p.score, reasons: p.reasons, durationMs: p.durationMs })),
    highlightCount: picked.length,
    candidateCount: candidates.length,
  };
}

/**
 * Build highlight sequences from kept spans WITHOUT touching the source:
 * the input plan/spans are never mutated (callers should deep-freeze in
 * tests to prove it); the result is one new sequence whose items are the
 * kept spans concatenated in timeline order, with A/V identity carried
 * per item. Export-readiness model: kept spans sorted, non-overlapping,
 * total kept duration exactly the sum of the spans.
 */
export function buildHighlightSequencesModel(keptSpans, { sequenceName = 'DropAI Highlights' } = {}) {
  if (!Array.isArray(keptSpans) || keptSpans.length === 0) {
    throw new Error('highlights: empty highlight list is an error, not an empty sequence');
  }
  const sorted = [...keptSpans].sort((a, b) => a.startMs - b.startMs);
  for (let i = 0; i < sorted.length; i++) {
    const s = sorted[i];
    if (!Number.isFinite(s.startMs) || !Number.isFinite(s.endMs) || s.endMs <= s.startMs) {
      throw new Error(`highlight span ${s.id || i} needs startMs < endMs`);
    }
    if (i > 0 && s.startMs < sorted[i - 1].endMs) {
      throw new Error('highlight spans must not overlap');
    }
  }
  let cursor = 0;
  const items = sorted.map((s) => {
    const item = {
      sourceId: s.id,
      sourceStartMs: s.startMs,
      sourceEndMs: s.endMs,
      newStartMs: cursor,
      newEndMs: cursor + (s.endMs - s.startMs),
      text: s.text || null,
    };
    cursor = item.newEndMs;
    return item;
  });
  return {
    sequences: [{ name: sequenceName, items, totalKeptMs: cursor, itemCount: items.length }],
    totalKeptMs: cursor,
    sourceUntouched: true,
    exportReady: { sorted: true, noOverlaps: true, noGapsInNewSequence: true },
  };
}

// ---------------------------------------------------------------------------
// Step 17 — Workflows: definition validation, run store, orchestration.
// Canonical chain: silence -> creator (pause for review by default) ->
// captions -> reframe LAST. Reframe moved earlier is REORDERED to last
// (with a warning) rather than silently run early. A step failure is
// recorded per-step and stops the run — never silently skipped.
// Run TTL: 7 days (10080 minutes), mirroring the observed active-run
// persistence shape (own implementation, local JSON files).
// ---------------------------------------------------------------------------

export const WORKFLOW_TTL_MINUTES = 10080;
export const WORKFLOW_STEP_TYPES = ['silence', 'creator', 'captions', 'reframe'];

export function validateWorkflowDefinition(def) {
  const errors = [];
  const warnings = [];
  if (!def || typeof def !== 'object') return { ok: false, errors: ['workflow definition must be an object'], warnings, definition: null };
  if (typeof def.name !== 'string' || def.name.trim().length === 0) errors.push('workflow name must be non-empty');
  else if (def.name.length > 40) errors.push('workflow name must be at most 40 characters');
  if (!Array.isArray(def.steps) || def.steps.length === 0) errors.push('workflow needs at least one step');
  const steps = [];
  if (Array.isArray(def.steps)) {
    for (let i = 0; i < def.steps.length; i++) {
      const st = def.steps[i];
      if (!st || !WORKFLOW_STEP_TYPES.includes(st.type)) {
        errors.push(`step ${i} has an unsupported type "${st?.type}" — v1 supports ${WORKFLOW_STEP_TYPES.join(', ')}`);
        continue;
      }
      steps.push({ type: st.type, enabled: st.enabled !== false, config: st.config || {} });
    }
  }
  if (steps.filter((s) => s.enabled).length === 0) errors.push('workflow needs at least one enabled step');
  // Reframe always last among enabled steps: reorder, with a warning.
  const enabled = steps.filter((s) => s.enabled);
  const reframeIdx = enabled.findIndex((s) => s.type === 'reframe');
  let normalized = steps;
  if (reframeIdx !== -1 && reframeIdx !== enabled.length - 1) {
    warnings.push('reframe moved to last (reframe always runs last; later steps would strand its work)');
    const reframe = enabled.splice(reframeIdx, 1)[0];
    enabled.push(reframe);
    const disabled = steps.filter((s) => !s.enabled);
    normalized = [...enabled, ...disabled];
  }
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    definition: errors.length === 0 ? { name: def.name, steps: normalized } : null,
  };
}

export function createWorkflowStore({ dir } = {}) {
  const memory = new Map();
  const fileFor = (id) => path.join(dir, `${id}.json`);
  function saveRun(run) {
    memory.set(run.id, run);
    if (dir) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(fileFor(run.id), JSON.stringify(run, null, 2), 'utf8');
    }
    return run;
  }
  function getRun(id) {
    if (memory.has(id)) return memory.get(id);
    if (dir) {
      try {
        const parsed = JSON.parse(fs.readFileSync(fileFor(id), 'utf8'));
        memory.set(id, parsed);
        return parsed;
      } catch { return null; }
    }
    return null;
  }
  function listRuns() {
    const ids = new Set(memory.keys());
    if (dir) {
      try {
        for (const f of fs.readdirSync(dir)) if (f.endsWith('.json')) ids.add(f.slice(0, -'.json'.length));
      } catch { /* missing dir */ }
    }
    return [...ids].sort();
  }
  return { saveRun, getRun, listRuns };
}

export function newWorkflowRun(definition, inputs = {}) {
  const now = new Date();
  return {
    id: `wf-${Date.now()}`,
    definition,
    inputs,
    state: 'running',
    steps: definition.steps.map((s) => ({
      type: s.type,
      enabled: s.enabled,
      status: s.enabled ? 'pending' : 'skipped',
      result: null,
      error: null,
    })),
    roughcutRunId: null,
    creatorPlan: inputs.creatorPlan || null,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + WORKFLOW_TTL_MINUTES * 60000).toISOString(),
  };
}

function isExpired(run) {
  return Date.now() > new Date(run.expiresAt).getTime();
}

function markRun(run, store) {
  run.updatedAt = new Date().toISOString();
  if (store) store.saveRun(run);
  return run;
}

/**
 * Run a workflow from the start. Drivers: { silence, creatorPreview,
 * creatorApply, captions, reframe } — each an async fn returning a result
 * object (or throwing). Creator pause: when the creator step config has
 * reviewMode 'pause' (the default), the run STOPS after preview with
 * state 'paused-for-review'; nothing after it runs until resume with
 * approval. A driver throwing marks that step failed, the run failed,
 * and later steps never run.
 */
export async function runWorkflow(definition, drivers = {}, { store = null, inputs = {} } = {}) {
  const checked = validateWorkflowDefinition(definition);
  if (!checked.ok) throw new Error(`invalid workflow: ${checked.errors.join('; ')}`);
  const def = checked.definition;
  const run = newWorkflowRun(def, inputs);
  if (checked.warnings.length > 0) run.warnings = checked.warnings;
  markRun(run, store);
  await advanceWorkflow(run, drivers, { store, fromPausedCreator: false });
  return run;
}

/** Advance a run from its first unfinished step (used by run + resume). */
export async function advanceWorkflow(run, drivers, { store = null, fromPausedCreator = false, approveCreator = false } = {}) {
  for (let i = 0; i < run.steps.length; i++) {
    const step = run.steps[i];
    if (!step.enabled || step.status === 'done' || step.status === 'skipped') continue;
    const wasPaused = step.status === 'paused';
    if (step.type === 'creator' && wasPaused && !approveCreator && !fromPausedCreator) {
      run.state = 'paused-for-review';
      return markRun(run, store);
    }
    step.status = 'running';
    markRun(run, store);
    try {
      if (step.type === 'silence') {
        if (typeof drivers.silence !== 'function') throw new Error('silence step needs a silence driver (silencePlan) — none supplied');
        step.result = await drivers.silence(run);
      } else if (step.type === 'creator') {
        const reviewMode = run.definition.steps.find((s) => s.type === 'creator')?.config?.reviewMode || 'pause';
        if (wasPaused || (fromPausedCreator && step.result?.preview)) {
          // Resuming a paused creator step: apply on approval only.
          if (!approveCreator) { step.status = 'paused'; run.state = 'paused-for-review'; return markRun(run, store); }
          if (typeof drivers.creatorApply !== 'function') throw new Error('creator apply needs a creatorApply driver — none supplied');
          step.result = { ...(step.result || {}), apply: await drivers.creatorApply(run) };
        } else {
          if (typeof drivers.creatorPreview !== 'function') throw new Error('creator step needs a creatorPreview driver (creatorPlan) — none supplied');
          const preview = await drivers.creatorPreview(run);
          run.roughcutRunId = preview?.runId || run.roughcutRunId;
          step.result = { preview };
          if (reviewMode === 'pause') {
            step.status = 'paused';
            run.state = 'paused-for-review';
            return markRun(run, store);
          }
          if (typeof drivers.creatorApply !== 'function') throw new Error('creator apply needs a creatorApply driver — none supplied');
          step.result.apply = await drivers.creatorApply(run);
        }
      } else if (step.type === 'captions') {
        if (typeof drivers.captions !== 'function') throw new Error('captions step needs a captions driver (captionPages + templatePath) — none supplied');
        step.result = await drivers.captions(run);
      } else if (step.type === 'reframe') {
        if (typeof drivers.reframe !== 'function') throw new Error('reframe step needs a reframe driver — none supplied');
        step.result = await drivers.reframe(run);
      }
      step.status = 'done';
      markRun(run, store);
    } catch (err) {
      step.status = 'failed';
      step.error = err.message;
      run.state = 'failed';
      run.failedStep = step.type;
      return markRun(run, store);
    }
  }
  run.state = 'completed';
  return markRun(run, store);
}

/** Resume a persisted run: continues from the next unfinished step. */
export async function resumeWorkflow(runId, drivers = {}, { store, approveCreator = true } = {}) {
  if (!store) throw new Error('resume needs a workflow store');
  const run = store.getRun(runId);
  if (!run) throw new Error(`unknown workflow run "${runId}"`);
  if (isExpired(run)) throw new Error(`workflow run "${runId}" expired (7-day TTL) — start a fresh run`);
  if (run.state === 'completed') return run;
  const pausedCreator = run.steps.some((s) => s.type === 'creator' && s.status === 'paused');
  if (pausedCreator && !approveCreator) {
    run.state = 'paused-for-review';
    return markRun(run, store);
  }
  await advanceWorkflow(run, drivers, { store, fromPausedCreator: pausedCreator, approveCreator });
  return run;
}

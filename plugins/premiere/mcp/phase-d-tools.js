// Drop AI — Phase D MCP tools (roadmap §9.2 steps 14–17, local decision
// workflow). Copyright by Dork Industry.
//
// LOCAL ONLY: no cloud model call, no account, no metering, no billing.
// Creator decisions come from the USER'S OWN LLM client: creator_prompt
// _build produces the prompt inputs, creator_plan_preview validates the
// returned plan and feeds it to the Phase B preview/apply core
// (roughcut_preview / roughcut_toggle / roughcut_apply — the SAME
// machinery, never a separate apply path). Chat Edit flips named spans
// in a plan and re-previews it. Highlights select locally and build a
// new sequence model (optionally via the selects-sequence JSX when a
// source path is supplied). Workflows run the canonical chain with a
// persisted run record and resume.
//
// Registration: registerPhaseDTools() is called from mcp/index.js
// alongside registerEditTools() / registerPhaseCTools().

import { z } from 'zod';
import path from 'node:path';
import { getDropAiDataDir } from '@drop-ai/common';
import { textEnvelope, errorEnvelope, execJson } from './tools.js';
import { createTranscriptStore } from './transcript-store.js';
import {
  CREATOR_TEMPLATES,
  CREATOR_TONES,
  buildCreatorPrompt,
  validateCutPlan,
  applyChatEdit,
  selectHighlights,
  buildHighlightSequencesModel,
  validateWorkflowDefinition,
  createWorkflowStore,
  runWorkflow,
  resumeWorkflow,
} from './phase-d.js';

function getDataDir(deps) {
  if (deps && deps.dataDir) return deps.dataDir;
  return getDropAiDataDir();
}

function getTranscriptStore(deps) {
  if (deps && deps.transcriptStore) return deps.transcriptStore;
  return createTranscriptStore({ dir: path.join(getDataDir(deps), 'transcripts') });
}

function getWorkflowStore(deps) {
  if (deps && deps.workflowStore) return deps.workflowStore;
  return createWorkflowStore({ dir: path.join(getDataDir(deps), 'workflows') });
}

function resolveWords(args, store) {
  if (Array.isArray(args.words) && args.words.length > 0) return args.words;
  if (args.transcriptId) {
    const found = store.get(args.transcriptId);
    if (!found) {
      throw new Error(
        `unknown transcriptId "${args.transcriptId}" — transcribe first (transcribe_sequence) or pass words directly`
      );
    }
    return found.words;
  }
  throw new Error('pass transcriptId (a stored transcript) or words directly');
}

const cutPlanSchema = z.object({
  scope: z.enum(['full', 'in-out']).default('full'),
  inPointSec: z.number().min(0).optional(),
  segments: z.array(
    z.object({
      id: z.string().min(1),
      startMs: z.number().min(0),
      endMs: z.number(),
      action: z.enum(['cut', 'keep']),
      text: z.string().optional(),
    })
  ),
  protectedRanges: z.array(z.object({ startMs: z.number().min(0), endMs: z.number() })).optional(),
});

async function previewPlan(relayClient, plan) {
  const result = await execJson(relayClient, `__dropai.previewCutPlan(${JSON.stringify(plan)})`);
  if (result && typeof result === 'object' && result.error) {
    return { error: result.code ? `${result.error} [${result.code}]` : result.error };
  }
  return { result };
}

export function createPhaseDTools(relayClient, deps = {}) {
  const exec = async (jsx) => execJson(relayClient, jsx);
  return [
    {
      name: 'creator_templates_list',
      description:
        'Phase D Creator (§6.1): list Drop AI\'s OWN local template and tone ' +
        'definitions (cut-rule hints for the user\'s LLM). These are not ' +
        'another tool\'s server IDs — no server IDs were recovered and none ' +
        'are invented. Pass a templateId/toneId to creator_prompt_build.',
      inputSchema: z.object({}),
      handler: async () => {
        try {
          return textEnvelope({ templates: CREATOR_TEMPLATES, tones: CREATOR_TONES });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },
    {
      name: 'creator_prompt_build',
      description:
        'Phase D Creator (§6.1), decision-prompt half: build the prompt ' +
        'inputs for the USER\'S OWN LLM client from the shared transcript ' +
        'plus clip data, brief, template id, tone id, and review mode. ' +
        'Drop AI makes NO model call here and invents NO decision — hand ' +
        'the returned prompt to your LLM, then feed its returned plan to ' +
        'creator_plan_preview. Review mode "pause" is the default: nothing ' +
        'is deleted until the user approves the preview.',
      inputSchema: z.object({
        transcriptId: z.string().optional(),
        words: z.array(z.object({ text: z.string(), start: z.number(), end: z.number() })).optional(),
        clips: z.array(z.object({ name: z.string().optional(), mediaPath: z.string().optional(), startSec: z.number().optional(), durationSec: z.number().optional() })).optional(),
        brief: z.string().max(500).optional().describe('Creator brief text (max 500 characters).'),
        templateId: z.string().optional(),
        toneId: z.string().optional(),
        reviewMode: z.enum(['pause', 'auto']).default('pause'),
      }),
      handler: async (args) => {
        try {
          const store = getTranscriptStore(deps);
          const words = resolveWords(args, store);
          const built = buildCreatorPrompt({
            words,
            clips: args.clips || [],
            brief: args.brief || '',
            templateId: args.templateId || null,
            toneId: args.toneId || null,
            reviewMode: args.reviewMode ?? 'pause',
          });
          return textEnvelope(built);
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },
    {
      name: 'creator_plan_validate',
      description:
        'Phase D Creator (§6.1), intake validation only: validate a ' +
        'returned cut plan in Drop AI\'s own format (sorted, non-' +
        'overlapping, at least one cut, no cut overlapping a protected ' +
        'range). Zero cuts is an error, never a silent success. Touches ' +
        'nothing on the timeline.',
      inputSchema: z.object({ plan: cutPlanSchema }),
      handler: async (args) => {
        try {
          const checked = validateCutPlan(args.plan);
          if (!checked.ok) return errorEnvelope(`invalid cut plan: ${checked.errors.join('; ')}`);
          return textEnvelope({ ok: true, ...checked, note: 'Plan is valid. Preview it with creator_plan_preview.' });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },
    {
      name: 'creator_plan_preview',
      description:
        'Phase D Creator (§6.1), intake + preview: validate a returned ' +
        'cut plan, then run it through the SAME Phase B preview core ' +
        '(roughcut_preview machinery: split + disable, nothing deleted, ' +
        'protected ranges untouched). Review with roughcut_toggle, apply ' +
        'with roughcut_apply, discard with roughcut_discard. Export-' +
        'readiness after apply is checked by roughcut_apply itself ' +
        '(no disabled spans remaining, no gaps, no overlaps); the live ' +
        'export and side-by-side proof on project 32 remain pending ' +
        'boss-machine validation and are NOT claimed here.',
      inputSchema: z.object({ plan: cutPlanSchema }),
      handler: async (args) => {
        try {
          const checked = validateCutPlan(args.plan);
          if (!checked.ok) return errorEnvelope(`invalid cut plan: ${checked.errors.join('; ')}`);
          const { result, error } = await previewPlan(relayClient, checked.plan);
          if (error) return errorEnvelope(error);
          return textEnvelope({
            ok: true,
            runId: result.runId,
            state: result.state,
            cutCount: checked.cutCount,
            keepCount: checked.keepCount,
            cutMs: checked.cutMs,
            warnings: checked.warnings,
            disabledSpans: result.disabledSpans ?? [],
            protectedSkipped: result.protectedSkipped ?? [],
            disableMechanism: result.disableMechanism,
            durationBeforeSec: result.durationBeforeSec,
            durationAfterSec: result.durationAfterSec,
            note: 'Preview only — nothing deleted. Apply with roughcut_apply after review.',
          });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },
    {
      name: 'chat_edit_preview',
      description:
        'Phase D Chat Edit (§6.2): apply a follow-up instruction to an ' +
        'existing cut plan — flip a named span cut<->keep, or set it to ' +
        'keep/cut by segment id, quoted text, or a distinctive phrase ' +
        'from its transcript text — then re-preview the revised plan ' +
        'through the SAME preview machinery as Creator. A no-effect or ' +
        'ambiguous instruction errors and changes nothing (no preview ' +
        'call is made). A revised plan with zero cuts errors as ' +
        'zero-change. After preview, apply with roughcut_apply.',
      inputSchema: z.object({
        plan: cutPlanSchema,
        instruction: z.string().min(1).describe('e.g. "keep cut-2", "flip the span about pricing", "cut \\"the long ramble\\""'),
      }),
      handler: async (args) => {
        try {
          let revised;
          try {
            revised = applyChatEdit(args.plan, args.instruction);
          } catch (err) {
            return errorEnvelope(err.message);
          }
          const { result, error } = await previewPlan(relayClient, revised.plan);
          if (error) return errorEnvelope(error);
          return textEnvelope({
            ok: true,
            instruction: args.instruction,
            changed: revised.changed,
            runId: result.runId,
            state: result.state,
            disabledSpans: result.disabledSpans ?? [],
            disableMechanism: result.disableMechanism,
            durationBeforeSec: result.durationBeforeSec,
            durationAfterSec: result.durationAfterSec,
            note: 'Chat edit preview only — nothing deleted. Apply with roughcut_apply after review.',
          });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },
    {
      name: 'highlights_select',
      description:
        'Phase D Highlights (§6.3), LOCAL selection v1: Drop AI\'s own ' +
        'rules on the shared transcript (emphasis words, exclamation / ' +
        'question, ideal length, 3–30 s duration, score >= 3 — see ' +
        'phase-d.js). No server selection is available locally and none ' +
        'is claimed. Returns the highlight spans; pair with ' +
        'highlights_build. Plain statements with no emphasis never qualify.',
      inputSchema: z.object({
        transcriptId: z.string().optional(),
        words: z.array(z.object({ text: z.string(), start: z.number(), end: z.number() })).optional(),
        maxHighlights: z.number().int().positive().default(5),
      }),
      handler: async (args) => {
        try {
          const store = getTranscriptStore(deps);
          const words = resolveWords(args, store);
          const picked = selectHighlights(words, { maxHighlights: args.maxHighlights ?? 5 });
          return textEnvelope(picked);
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },
    {
      name: 'highlights_build',
      description:
        'Phase D Highlights (§6.3): build highlight sequences from kept ' +
        'spans through the same split+disable+ripple+relink pipeline ' +
        'shape as Creator — as a NEW sequence model (source plan never ' +
        'mutated, kept duration exactly the sum of highlight spans). ' +
        'When sourcePath is supplied, the spans are also sent to the ' +
        'selects-sequence JSX builder (the new-sequence builder); ' +
        'without it the tool returns the plan-only model and says so. ' +
        'Live export of the new sequences remains pending boss-machine ' +
        'validation and is NOT claimed here.',
      inputSchema: z.object({
        spans: z.array(z.object({ id: z.string().min(1), startMs: z.number().min(0), endMs: z.number(), text: z.string().optional() })).min(1),
        sequenceName: z.string().optional(),
        sourcePath: z.string().optional().describe('Source media path for the JSX new-sequence build. Omit for plan-only mode.'),
      }),
      handler: async (args) => {
        try {
          const model = buildHighlightSequencesModel(args.spans, { sequenceName: args.sequenceName || 'DropAI Highlights' });
          if (!args.sourcePath) {
            return textEnvelope({ ...model, buildMode: 'plan-only', note: 'Plan-only: no sourcePath supplied, so no JSX build was attempted and the source sequence was not touched.' });
          }
          const plan = {
            sequenceName: args.sequenceName || 'DropAI Highlights',
            items: [{ sourcePath: args.sourcePath, cuts: args.spans.map((s) => ({ startSec: s.startMs / 1000, endSec: s.endMs / 1000 })) }],
            stabilize: false,
          };
          const result = await exec(`__dropai.buildSelectsSequence(${JSON.stringify(plan)})`);
          if (result && typeof result === 'object' && result.error) {
            return errorEnvelope(result.code ? `${result.error} [${result.code}]` : result.error);
          }
          return textEnvelope({
            ...model,
            buildMode: 'jsx-selects-sequence',
            jsxSequenceName: result.sequenceName,
            placed: result.placed ?? [],
            skipped: result.skipped ?? [],
          });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },
    {
      name: 'workflow_validate',
      description:
        'Phase D Workflows (§6.15): validate a workflow definition ' +
        '(name 1–40 chars, steps from silence/creator/captions/reframe). ' +
        'Reframe is always last: a definition with reframe earlier is ' +
        'returned reordered to last with a warning, never run early.',
      inputSchema: z.object({
        definition: z.object({
          name: z.string(),
          steps: z.array(z.object({ type: z.string(), enabled: z.boolean().optional(), config: z.object({}).passthrough().optional() })),
        }),
      }),
      handler: async (args) => {
        try {
          const checked = validateWorkflowDefinition(args.definition);
          if (!checked.ok) return errorEnvelope(`invalid workflow: ${checked.errors.join('; ')}`);
          return textEnvelope({ ok: true, definition: checked.definition, warnings: checked.warnings });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },
    {
      name: 'workflow_run',
      description:
        'Phase D Workflows (§6.15): run the canonical chain in order — ' +
        'silence (auto-applied from silencePlan) -> creator (preview, ' +
        'then PAUSE for review by default; nothing after it runs until ' +
        'workflow_resume approves) -> captions (MOGRT pages) -> reframe ' +
        'LAST. Each step\'s result is recorded on the persisted run; a ' +
        'step failure stops the run and is reported per-step, never ' +
        'silently skipped. The run persists (7-day TTL) for resume.',
      inputSchema: z.object({
        definition: z.object({
          name: z.string(),
          steps: z.array(z.object({ type: z.string(), enabled: z.boolean().optional(), config: z.object({}).passthrough().optional() })),
        }),
        silencePlan: cutPlanSchema.optional().describe('Cut plan for the silence step (from silence_preview input or silenceSpansToCutPlan).'),
        creatorPlan: cutPlanSchema.optional().describe('Cut plan decided by the user\'s LLM (via creator_prompt_build).'),
        captionPages: z.array(z.object({ text: z.string(), start: z.number(), end: z.number() })).optional(),
        captionTemplatePath: z.string().optional(),
        reframe: z.object({ numerator: z.number().positive().optional(), denominator: z.number().positive().optional(), motionPreset: z.string().optional(), newName: z.string().optional() }).optional(),
      }),
      handler: async (args) => {
        try {
          const store = getWorkflowStore(deps);
          const inputs = {
            silencePlan: args.silencePlan || null,
            creatorPlan: args.creatorPlan || null,
            captionPages: args.captionPages || null,
            captionTemplatePath: args.captionTemplatePath || null,
            reframe: args.reframe || null,
          };
          const drivers = {
            silence: async () => {
              if (!inputs.silencePlan) throw new Error('silence step needs silencePlan');
              const checked = validateCutPlan(inputs.silencePlan);
              if (!checked.ok) throw new Error(`invalid silencePlan: ${checked.errors.join('; ')}`);
              const { result, error } = await previewPlan(relayClient, checked.plan);
              if (error) throw new Error(error);
              const applied = await exec(`__dropai.applyPreview(${JSON.stringify(result.runId)}, ${JSON.stringify({ crossfades: false, crossfadeName: 'Constant Power', crossfadeDuration: '0.04' })})`);
              if (applied && typeof applied === 'object' && applied.error) throw new Error(applied.error);
              return { previewRunId: result.runId, applied };
            },
            creatorPreview: async () => {
              if (!inputs.creatorPlan) throw new Error('creator step needs creatorPlan (decided by the user\'s LLM)');
              const checked = validateCutPlan(inputs.creatorPlan);
              if (!checked.ok) throw new Error(`invalid creatorPlan: ${checked.errors.join('; ')}`);
              const { result, error } = await previewPlan(relayClient, checked.plan);
              if (error) throw new Error(error);
              return result;
            },
            creatorApply: async (run) => {
              const runId = run.roughcutRunId;
              if (!runId) throw new Error('creator apply needs a preview runId — run the creator preview first');
              const applied = await exec(`__dropai.applyPreview(${JSON.stringify(runId)}, ${JSON.stringify({ crossfades: false, crossfadeName: 'Constant Power', crossfadeDuration: '0.04' })})`);
              if (applied && typeof applied === 'object' && applied.error) throw new Error(applied.error);
              return applied;
            },
            captions: async () => {
              if (!inputs.captionPages || !inputs.captionTemplatePath) throw new Error('captions step needs captionPages + captionTemplatePath');
              let sharedTrack = null;
              const placed = [];
              for (let i = 0; i < inputs.captionPages.length; i++) {
                const page = inputs.captionPages[i];
                const captionId = `workflow-caption-${i}`;
                const result = await exec(`__dropai.placeCaptionMogrt(${JSON.stringify(inputs.captionTemplatePath)}, ${page.start}, ${page.end}, ${JSON.stringify(captionId)}, ${JSON.stringify({ Text: page.text })}, ${JSON.stringify('1')}, null, ${sharedTrack === null ? 'null' : sharedTrack})`);
                if (result && typeof result === 'object' && result.error) throw new Error(result.error);
                if (sharedTrack === null && typeof result.track === 'number') sharedTrack = result.track;
                placed.push({ page: i, text: page.text, track: result.track });
              }
              return { placed, track: sharedTrack };
            },
            reframe: async () => {
              const opts = {
                numerator: inputs.reframe?.numerator ?? 9,
                denominator: inputs.reframe?.denominator ?? 16,
                motionPreset: inputs.reframe?.motionPreset ?? 'default',
                newName: inputs.reframe?.newName || null,
                targetWidth: null,
                targetHeight: null,
              };
              const result = await exec(`__dropai.autoReframeSequenceNative(${JSON.stringify(opts)})`);
              if (result && typeof result === 'object' && result.error) throw new Error(result.error);
              return result;
            },
          };
          const run = await runWorkflow(args.definition, drivers, { store, inputs });
          return textEnvelope({
            ok: run.state === 'completed' || run.state === 'paused-for-review',
            runId: run.id,
            state: run.state,
            steps: run.steps,
            failedStep: run.failedStep || null,
            warnings: run.warnings || [],
            expiresAt: run.expiresAt,
            note: run.state === 'paused-for-review'
              ? 'Paused at the creator step for review: creator spans are preview-disabled only, captions and reframe have NOT run. Approve with workflow_resume.'
              : run.state === 'failed'
                ? `Stopped at the failed step (${run.failedStep}); later steps did not run. Fix the input and resume or re-run.`
                : 'Workflow completed: silence, creator, captions, reframe (last).',
          });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },
    {
      name: 'workflow_resume',
      description:
        'Phase D Workflows (§6.15): resume a persisted run from its next ' +
        'unfinished step — finished steps are NOT redone. A run paused ' +
        'at the creator step applies the creator preview only when ' +
        'approveCreator is true (default); otherwise it stays paused. ' +
        'Expired runs (7-day TTL) refuse with an error.',
      inputSchema: z.object({
        runId: z.string().min(1),
        approveCreator: z.boolean().default(true),
      }),
      handler: async (args) => {
        try {
          const store = getWorkflowStore(deps);
          // Rebuild the same drivers as workflow_run, reading inputs from the stored run.
          const run0 = store.getRun(args.runId);
          if (!run0) return errorEnvelope(`unknown workflow run "${args.runId}"`);
          const inputs = run0.inputs || {};
          const drivers = {
            silence: async () => {
              if (!inputs.silencePlan) throw new Error('silence step needs silencePlan');
              const { result, error } = await previewPlan(relayClient, inputs.silencePlan);
              if (error) throw new Error(error);
              const applied = await exec(`__dropai.applyPreview(${JSON.stringify(result.runId)}, ${JSON.stringify({ crossfades: false, crossfadeName: 'Constant Power', crossfadeDuration: '0.04' })})`);
              if (applied && typeof applied === 'object' && applied.error) throw new Error(applied.error);
              return { previewRunId: result.runId, applied };
            },
            creatorPreview: async () => {
              const { result, error } = await previewPlan(relayClient, inputs.creatorPlan);
              if (error) throw new Error(error);
              return result;
            },
            creatorApply: async (run) => {
              const runId = run.roughcutRunId;
              if (!runId) throw new Error('creator apply needs a preview runId');
              const applied = await exec(`__dropai.applyPreview(${JSON.stringify(runId)}, ${JSON.stringify({ crossfades: false, crossfadeName: 'Constant Power', crossfadeDuration: '0.04' })})`);
              if (applied && typeof applied === 'object' && applied.error) throw new Error(applied.error);
              return applied;
            },
            captions: async () => {
              if (!inputs.captionPages || !inputs.captionTemplatePath) throw new Error('captions step needs captionPages + captionTemplatePath');
              let sharedTrack = null;
              const placed = [];
              for (let i = 0; i < inputs.captionPages.length; i++) {
                const page = inputs.captionPages[i];
                const result = await exec(`__dropai.placeCaptionMogrt(${JSON.stringify(inputs.captionTemplatePath)}, ${page.start}, ${page.end}, ${JSON.stringify(`workflow-caption-${i}`)}, ${JSON.stringify({ Text: page.text })}, ${JSON.stringify('1')}, null, ${sharedTrack === null ? 'null' : sharedTrack})`);
                if (result && typeof result === 'object' && result.error) throw new Error(result.error);
                if (sharedTrack === null && typeof result.track === 'number') sharedTrack = result.track;
                placed.push({ page: i, text: page.text, track: result.track });
              }
              return { placed, track: sharedTrack };
            },
            reframe: async () => {
              const opts = {
                numerator: inputs.reframe?.numerator ?? 9,
                denominator: inputs.reframe?.denominator ?? 16,
                motionPreset: inputs.reframe?.motionPreset ?? 'default',
                newName: inputs.reframe?.newName || null,
                targetWidth: null,
                targetHeight: null,
              };
              const result = await exec(`__dropai.autoReframeSequenceNative(${JSON.stringify(opts)})`);
              if (result && typeof result === 'object' && result.error) throw new Error(result.error);
              return result;
            },
          };
          const run = await resumeWorkflow(args.runId, drivers, { store, approveCreator: args.approveCreator ?? true });
          return textEnvelope({
            ok: run.state === 'completed' || run.state === 'paused-for-review',
            runId: run.id,
            state: run.state,
            steps: run.steps,
            failedStep: run.failedStep || null,
            note: run.state === 'paused-for-review'
              ? 'Still paused at the creator step (approval not given).'
              : run.state === 'failed'
                ? `Stopped at the failed step (${run.failedStep}); later steps did not run.`
                : 'Workflow resumed and completed from its persisted state.',
          });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },
    {
      name: 'workflow_get',
      description:
        'Phase D Workflows (§6.15): read a persisted workflow run ' +
        '(state, per-step status, expiry) without running anything.',
      inputSchema: z.object({ runId: z.string().min(1) }),
      handler: async (args) => {
        try {
          const store = getWorkflowStore(deps);
          const run = store.getRun(args.runId);
          if (!run) return errorEnvelope(`unknown workflow run "${args.runId}"`);
          return textEnvelope({ runId: run.id, state: run.state, steps: run.steps, failedStep: run.failedStep || null, expiresAt: run.expiresAt, createdAt: run.createdAt });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },
  ];
}

export function registerPhaseDTools(server, relayClient, deps = {}) {
  for (const tool of createPhaseDTools(relayClient, deps)) {
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: tool.inputSchema },
      tool.handler
    );
  }
}

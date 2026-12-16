// Drop AI — effect-stack format + built-in stacks (Phase C step 12).
// Copyright by Dork Industry.
//
// Drop AI's OWN stack format (same shape class as any effect recipe —
// effect plus values plus keyframes — but Drop AI's own JSON shape,
// field names, and stacks; no other product's stack file, donor
// project, preset entry, or description is copied here):
//
//   {
//     format: 'dropai-effect-stack/1',
//     name: 'dropai-zoom-out-intro',
//     effects: [{
//       displayName: 'Transform',      // QE lookup name (localised
//       matchName: 'Transform',        //  installs pass their own list)
//       values: [{ name: 'Scale', value: 100 }],
//       keyframes: [{
//         property: 'Scale',
//         times: [0, 1.5],              // seconds, clip-relative
//         values: [130, 100],
//         interpolations: ['smooth', 'smooth'],
//       }],
//     }],
//   }
//
// Rules enforced by validateEffectStack (and again by the JSX applier):
// keyframe times/values/interpolations stay parallel (equal length),
// times are non-decreasing, and keys past the clip's out-point are
// dropped at apply time (reported as droppedKeys), never applied.
// Re-applying a stack to a clip that already carries the effect updates
// its values instead of adding a duplicate (reported as updated).

export const EFFECT_STACK_FORMAT = 'dropai-effect-stack/1';

export const DROP_AI_STACKS = [
  {
    format: EFFECT_STACK_FORMAT,
    name: 'dropai-zoom-out-intro',
    description: 'Drop AI intro: a Transform zoom-out that settles from 130% to 100% over the opening seconds.',
    effects: [
      {
        displayName: 'Transform',
        matchName: 'Transform',
        values: [],
        keyframes: [
          {
            property: 'Scale',
            times: [0, 1.5],
            values: [130, 100],
            interpolations: ['smooth', 'smooth'],
          },
        ],
      },
    ],
  },
  {
    format: EFFECT_STACK_FORMAT,
    name: 'dropai-punch-in',
    description: 'Drop AI punch-in: a short Transform push from 100% to 115% and back, for emphasis beats.',
    effects: [
      {
        displayName: 'Transform',
        matchName: 'Transform',
        values: [],
        keyframes: [
          {
            property: 'Scale',
            times: [0, 0.25, 0.75, 1.0],
            values: [100, 115, 115, 100],
            interpolations: ['smooth', 'smooth', 'smooth', 'smooth'],
          },
        ],
      },
    ],
  },
];

export function findBuiltInStack(name) {
  return DROP_AI_STACKS.find((s) => s.name === name) || null;
}

/**
 * Validate a Drop AI effect stack. Returns a normalised copy, or throws
 * a typed error naming the offending effect/property.
 */
export function validateEffectStack(stack) {
  if (!stack || typeof stack !== 'object' || Array.isArray(stack)) {
    throw new Error('effect stack must be an object with format, name and effects');
  }
  if (stack.format !== EFFECT_STACK_FORMAT) {
    throw new Error(
      `unsupported effect-stack format "${String(stack.format)}" — want "${EFFECT_STACK_FORMAT}"`
    );
  }
  if (typeof stack.name !== 'string' || stack.name.length === 0) {
    throw new Error('effect stack needs a non-empty name');
  }
  if (!Array.isArray(stack.effects) || stack.effects.length === 0) {
    throw new Error(`effect stack "${stack.name}" needs at least one effect`);
  }
  const effects = stack.effects.map((fx, ei) => {
    if (!fx || typeof fx.displayName !== 'string' || fx.displayName.length === 0) {
      throw new Error(`effect ${ei} in stack "${stack.name}" needs a displayName`);
    }
    const values = Array.isArray(fx.values) ? fx.values : [];
    for (const v of values) {
      if (!v || typeof v.name !== 'string' || v.name.length === 0 || v.value === undefined) {
        throw new Error(`effect "${fx.displayName}" has a value without a name or value`);
      }
    }
    const keyframes = Array.isArray(fx.keyframes) ? fx.keyframes : [];
    for (const kf of keyframes) {
      if (!kf || typeof kf.property !== 'string' || kf.property.length === 0) {
        throw new Error(`effect "${fx.displayName}" has a keyframe block without a property`);
      }
      const n = Array.isArray(kf.times) ? kf.times.length : -1;
      if (
        n < 0 ||
        !Array.isArray(kf.values) ||
        kf.values.length !== n ||
        !Array.isArray(kf.interpolations) ||
        kf.interpolations.length !== n
      ) {
        throw new Error(
          `effect "${fx.displayName}" property "${kf.property}": keyframe times, values and interpolations must be parallel arrays of equal length`
        );
      }
      for (let i = 0; i < n; i++) {
        if (!Number.isFinite(kf.times[i]) || kf.times[i] < 0) {
          throw new Error(
            `effect "${fx.displayName}" property "${kf.property}": keyframe time ${i} must be a finite number >= 0`
          );
        }
        if (i > 0 && kf.times[i] < kf.times[i - 1]) {
          throw new Error(
            `effect "${fx.displayName}" property "${kf.property}": keyframe times must be non-decreasing`
          );
        }
      }
    }
    return {
      displayName: fx.displayName,
      matchName: typeof fx.matchName === 'string' && fx.matchName.length > 0 ? fx.matchName : fx.displayName,
      values: values.map((v) => ({ name: v.name, value: v.value })),
      keyframes: keyframes.map((kf) => ({
        property: kf.property,
        times: [...kf.times],
        values: [...kf.values],
        interpolations: [...kf.interpolations],
      })),
    };
  });
  return { format: EFFECT_STACK_FORMAT, name: stack.name, effects };
}

/**
 * Resolve keyframe times for application: clip-relative times become
 * absolute timeline times, intro stacks shift earlier by settleSec so
 * the zoom-out settles at the clip start, and keys past the clip end
 * are dropped (counted, never applied).
 * @returns {{ keys: { property, timeSec, value, interpolation }[], droppedKeys: number }}
 */
export function resolveStackKeyframes(stack, opts = {}) {
  const valid = validateEffectStack(stack);
  const clipStartSec = opts.clipStartSec || 0;
  const clipEndSec = opts.clipEndSec === undefined || opts.clipEndSec === null
    ? null
    : opts.clipEndSec;
  const settleSec = opts.intro === true
    ? (opts.settleSec === undefined || opts.settleSec === null ? 0.5 : opts.settleSec)
    : 0;
  const keys = [];
  let droppedKeys = 0;
  for (const fx of valid.effects) {
    for (const kf of fx.keyframes) {
      for (let i = 0; i < kf.times.length; i++) {
        let t = clipStartSec + kf.times[i] - settleSec;
        if (t < clipStartSec) t = clipStartSec;
        if (clipEndSec !== null && t > clipEndSec) {
          droppedKeys += 1;
          continue;
        }
        keys.push({
          effect: fx.displayName,
          property: kf.property,
          timeSec: Math.round(t * 1000) / 1000,
          value: kf.values[i],
          interpolation: kf.interpolations[i],
        });
      }
    }
  }
  return { keys, droppedKeys };
}

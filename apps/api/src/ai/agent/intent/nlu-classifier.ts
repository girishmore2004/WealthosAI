import { NLU_MODEL } from "./nlu-model";
import { tokenize } from "./nlu-features";

interface NBModel {
  classes: readonly string[];
  priors: readonly number[];
  unk: readonly number[];
  ll: Readonly<Record<string, readonly number[]>>;
}

export interface Prediction {
  label: string;
  prob: number;
  /** Probability gap to the runner-up: small means the model is torn. */
  margin: number;
}

function predictWith(model: NBModel, normalized: string): Prediction | null {
  const toks = tokenize(normalized);
  if (toks.length === 0) return null;
  const scores = model.classes.map((_, i) => model.priors[i]);
  let known = 0;
  for (const t of toks) {
    const row = model.ll[t];
    if (row) known++;
    for (let i = 0; i < scores.length; i++) scores[i] += row ? row[i] : model.unk[i];
  }
  if (known === 0) return null; // nothing the model has seen: no opinion
  const max = Math.max(...scores);
  const exp = scores.map((s) => Math.exp(s - max));
  const sum = exp.reduce((a, b) => a + b, 0);
  const probs = exp.map((e) => e / sum);
  const order = probs.map((p, i) => [p, i] as const).sort((a, b) => b[0] - a[0]);
  return { label: model.classes[order[0][1]], prob: order[0][0], margin: order[0][0] - (order[1]?.[0] ?? 0) };
}

/** Statistical intent guess for a normalised message (never a refusal: that class does not exist in the model). */
export function predictIntent(normalized: string): Prediction | null {
  return predictWith(NLU_MODEL.intent, normalized);
}

/** Which action tool an action request most likely means. */
export function predictActionTool(normalized: string): Prediction | null {
  return predictWith(NLU_MODEL.action, normalized);
}

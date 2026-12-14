// Features shared by the NLU model's training script and its runtime: lower-case word unigrams and bigrams over the
// normalised message, with numbers and amounts collapsed so "add 450" and "add 2500" look the same to the model.
export function tokenize(normalized: string): string[] {
  const words = normalized
    .toLowerCase()
    .replace(/₹\s?\d[\d,.]*|\b\d[\d,.]*\s*(?:k|lakhs?|lacs?|crores?|cr)\b/g, " AMT ")
    .replace(/\b20\d{2}\b/g, " YEAR ")
    .replace(/\d[\d,.]*%/g, " PCT ")
    .replace(/\d[\d,.]*/g, " NUM ")
    .replace(/[^a-z' A-Z-]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 0 && !STOP.has(w));
  const out = [...words];
  for (let i = 0; i + 1 < words.length; i++) out.push(`${words[i]}_${words[i + 1]}`);
  return out;
}

const STOP = new Set(["the", "a", "an", "of", "to", "is", "are", "be", "it", "this", "that", "for", "in", "on", "at", "and", "or", "with", "please", "me"]);

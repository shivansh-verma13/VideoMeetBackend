import { terms } from "./cited-answer-composer.mjs";

// Sparse TF-IDF vectors use word and consecutive-word features. They are
// constructed only from the authorized revisions supplied for one request.
function features(text) {
  const words = (text.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []);
  const useful = terms(text);
  const counts = new Map();
  const add = feature => counts.set(feature, (counts.get(feature) ?? 0) + 1);
  for (let i = 0; i < words.length; i++) {
    if (useful.has(words[i])) add(words[i]);
    if (i > 0 && useful.has(words[i - 1]) && useful.has(words[i])) {
      add(words[i - 1] + " " + words[i]);
    }
  }
  return counts;
}

export function createLocalReviewedVectorIndex(documents) {
  const postings = new Map();
  const documentCount = documents.length;
  const frequencies = documents.map(document => features(document.text));
  const documentFrequency = new Map();
  for (const counts of frequencies) {
    for (const feature of counts.keys()) {
      if (!postings.has(feature)) postings.set(feature, []);
      documentFrequency.set(feature, (documentFrequency.get(feature) ?? 0) + 1);
    }
  }
  const weight = (feature, count) => (1 + Math.log(count)) *
    (1 + Math.log((documentCount + 1) / ((documentFrequency.get(feature) ?? 0) + 1)));
  for (const [index, counts] of frequencies.entries()) {
    const vector = [...counts].map(([feature, count]) => [feature, weight(feature, count)]);
    const length = Math.sqrt(vector.reduce((sum, [, value]) => sum + value ** 2, 0));
    if (length === 0) continue;
    for (const [feature, value] of vector) {
      postings.get(feature).push({ index, weight: value / length });
    }
  }
  // Keeping only postings, norms, and exact refs avoids retaining raw texts.
  const refs = documents.map(document => document.ref);
  return {
    search(query, limit = 10) {
      const vector = [...features(query)].map(([feature, count]) => [feature, weight(feature, count)]);
      const length = Math.sqrt(vector.reduce((sum, [, value]) => sum + value ** 2, 0));
      if (length === 0) return [];
      const scores = new Map();
      for (const [feature, value] of vector) {
        for (const posting of postings.get(feature) ?? []) {
          const score = posting.weight * value / length;
          scores.set(posting.index, (scores.get(posting.index) ?? 0) + score);
        }
      }
      return [...scores].map(([index, score]) => ({ ref: refs[index], score }))
        .sort((a, b) => b.score - a.score).slice(0, limit);
    },
  };
}

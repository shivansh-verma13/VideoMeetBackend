import {readFile} from "node:fs/promises";
import {createHash} from "node:crypto";
import {setImmediate as yieldEventLoop} from "node:timers/promises";
import {Tokenizer} from "@huggingface/tokenizers";

// Artifacts are bundled with the backend. No external inference request or transcript cache.
const revision = "389b9f64be5aa4ae7a6bc6fe95ef20ce485ae5da";
const hashes = {
  "model.safetensors": "f95ffde02ad06f63ae38eb9d400038cd5ccaf8411ec3cb650c6025113f96cbb8",
  "tokenizer.json": "e67e803f624fb4d67dea1c730d06e1067e1b14d830e2c2202569e3ef0f70bb50",
  "tokenizer_config.json": "6725995e3ab3039857ff5bd99178a7cdf42863abb04449e7bb31feb1f55fe567",
};
async function asset(name) {
  const bytes = await readFile(new URL("./potion-base-2M/" + name, import.meta.url));
  if (createHash("sha256").update(bytes).digest("hex") !== hashes[name]) {
    throw new Error("Semantic model integrity check failed");
  }
  return bytes;
}
export async function loadSentenceSearch() {
  const [bytes, vocabulary, config] = await Promise.all(Object.keys(hashes).map(asset));
  const tokenizer = new Tokenizer(JSON.parse(vocabulary), JSON.parse(config));
  const offset = 8 + Number(bytes.readBigUInt64LE());
  const width = 64;
  const weights = new Float32Array(bytes.buffer, bytes.byteOffset + offset, 29528 * width);
  function encode(text) {
    const vector = new Float32Array(width);
    for (const id of tokenizer.encode(text, {add_special_tokens:false}).ids) {
      if (id === 1) continue; // [UNK]
      for (let i = 0; i < width; i++) vector[i] += weights[id * width + i];
    }
    const length = Math.hypot(...vector);
    if (length) for (let i = 0; i < width; i++) vector[i] /= length;
    return vector;
  }
  function query(text) {
    const embedding = encode(text);
    function cosine(sentence) {
      const target = encode(sentence);
      let score = 0;
      for (let i = 0; i < width; i++) score += embedding[i] * target[i];
      return score;
    }
    async function rank(documents) {
      const hits = [];
      for (let i = 0; i < documents.length; i++) {
        if (i && i % 8 === 0) await yieldEventLoop();
        const row = documents[i];
        const score = cosine(row.text);
        if (score > 0) hits.push({ref:row.ref, score});
      }
      return hits.sort((a,b) => b.score - a.score).slice(0,10);
    }
    return {cosine, rank};
  }
  return {query, embed:text=>Array.from(encode(text)), model:"potion-base-2M", revision, dimension:width};
}

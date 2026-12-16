# Meeting evidence ranking review
The current baseline is lexical (BM25-style). This PR candidate trains the earlier pairwise learning-to-rank model on six fictional meetings, then compares it with the baseline on nine different meetings (seven answerable queries and two abstention cases). This benchmark is a test fixture, not a measurement of real meetings or a production quality claim.

| Ranker | Top 1 | MRR | nDCG@3 | False answers on abstention queries |
| --- | --- | --- | --- | --- |
| Lexical baseline | 3/7 | 0.714 | 0.789 | 0/2 |
| Trained pairwise reranker | 2/7 | 0.643 | 0.736 | 0/2 |

Decision: keep the lexical default. The learned model stays off. The reranker reorders existing results only after account, meeting and consent scoping; it cannot expand the baseline citation set. If any existing result was supplied only by query expansion and the model cannot compare it, the baseline order is preserved. The offline benchmark code cannot enable the hosted feature.

Run `node --test meeting-ai/ranker-gate.test.cjs` and `node meeting-ai/ranker-benchmark.cjs` from `public-auth`. A new train/validation/holdout split and representative human labels are needed before the result warrants production review; do not optimize to this holdout. It is safe to wire a better candidate under the same gate without changing the agent’s confirmation rules.

## Offline pretrained semantic comparison

The same holdout was evaluated through actual ONNX CPU inference using 384-dimensional MiniLM embeddings (attention-masked mean pooling, L2 normalization), compared with lexical retrieval and a fixed weighted hybrid. The semantic cutoff was calibrated on unrelated prompts and the six training meetings, not on the holdout. No queries, segments, or credentials were sent to a provider. The repository deliberately does not contain model weights or load these dependencies in the application.

| Ranker | Top 1 | MRR | nDCG@3 | False answers on abstention queries |
| --- | --- | --- | --- | --- |
| Pretrained semantic | 2/7 | 0.619 | 0.718 | 0/2 |
| Fixed lexical + pretrained hybrid | 3/7 | 0.714 | 0.789 | 0/2 |

This hybrid tied the baseline and the semantic-only ranker did worse. Neither was promoted. These tiny fictional results do not establish retrieval quality for real conversations. The approximately 22 MiB quantized model and short CPU run demonstrate feasibility on the lab computer only, not performance or suitability on the production free tier.

Model source (Apache 2.0): https://huggingface.co/Xenova/all-MiniLM-L6-v2/tree/b93c588d2682bc2c3ced0fae8a50f3f48004185a. Use `tokenizer.json` and `onnx/model_quantized.onnx` (save as `model.onnx`), with wheel releases `onnxruntime==1.23.2` and `tokenizers==0.22.2`. Run `python meeting-ai/semantic-benchmark.py --snapshot /path/to/local-snapshot`. The script verifies both SHA-256 hashes and never fetches model files during inference.

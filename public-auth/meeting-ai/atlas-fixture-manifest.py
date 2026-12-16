"""Prepare only fixed fictional documents. This script never contacts Atlas."""
import argparse
import hashlib
import importlib.util
import json
import math
from pathlib import Path

MODEL = "minilm_l6_b93c588d2682bc2c3ced0fae8a50f3f48004185a"
DIMS = 384
SAIL = "The fictional observatory deferred the moon sail launch until Thursday."
BUDGET = "Mina approved the fictional microscope equipment budget."
QUESTION = "What day did the team move the moon sail launch to?"
FIXTURES = [("a", "sail", SAIL), ("a", "budget", BUDGET), ("b", "decoy", SAIL)]

def normalize(vector):
    if len(vector) != DIMS or not all(math.isfinite(v) for v in vector) or not .999 <= math.hypot(*vector) <= 1.001:
        raise ValueError("Expected a finite normalized 384-dimensional vector")
    return [round(float(v), 7) for v in vector]

def generate(snapshot):
    spec = importlib.util.spec_from_file_location("semantic_benchmark", Path(__file__).with_name("semantic-benchmark.py"))
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    for name, expected in m.MODEL_SHA256.items():
        with (snapshot/name).open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != expected:
                raise ValueError("Wrong pinned hash: " + name)
    tokenizer = m.Tokenizer.from_file(str(snapshot/"tokenizer.json"))
    tokenizer.enable_truncation(max_length=160)
    tokenizer.enable_padding()
    opts = m.ort.SessionOptions()
    opts.intra_op_num_threads = 2
    opts.inter_op_num_threads = 1
    session = m.ort.InferenceSession(str(snapshot/"model.onnx"), sess_options=opts, providers=["CPUExecutionProvider"])
    return [normalize(v) for v in m.embed(session, tokenizer, [SAIL, BUDGET, QUESTION]).tolist()]

def manifest(vectors):
    sail, budget, query = [normalize(v) for v in vectors]
    docs = []
    for tenant, segment, line in FIXTURES:
        docs.append({
            "_id": f"atlas_fixture_{segment}", "tenantId": f"atlas_fixture_tenant_{tenant}",
            "meetingId": f"atlas_fixture_meeting_{tenant}", "participantIds": [f"atlas_fixture_account_{tenant}"],
            "current": True, "modelVersion": MODEL, "generation": f"atlas_fixture_gen_{tenant}",
            "revision": 0, "segmentId": f"atlas_fixture_{segment}", "embedding": sail if line == SAIL else budget,
        })
    canon = json.dumps(docs, separators=(",", ":"), sort_keys=True, allow_nan=False)
    return {
        "dryRun": True, "database": "videomeet_ai_staging", "collection": "transcript_vectors",
        "index": "videomeet_transcript_vectors", "model": MODEL,
        "dimensions": DIMS, "docsSha256": hashlib.sha256(canon.encode()).hexdigest(),
        "documents": docs, "queryVector": query,
    }

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--snapshot", type=Path, required=True)
    print(json.dumps(manifest(generate(parser.parse_args().snapshot)), separators=(",", ":"), sort_keys=True, allow_nan=False))

"""Offline evaluation only; accepts a local snapshot and never uses a provider.
No production runtime loads this module or model. All inputs are fictional.
"""
from pathlib import Path
import argparse
import json
import hashlib
import subprocess
import time

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

HERE = Path(__file__).resolve().parent
MODEL_SHA256 = {
  'tokenizer.json':'da0e79933b9ed51798a3ae27893d3c5fa4a201126cef75586296df9b4d2c62a0',
  'model.onnx':'afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1',
}
JS_DATA = r"""
const {training,holdout}=require('./ranker-benchmark.cjs');
const {searchLocal}=require('./search-local.cjs');
const data=[...training,...holdout].map((d,i)=>({ ...d, split:i<training.length?'train':'holdout',
  lexical:searchLocal(d.q,d.segments).map(h=>[h.source.segmentId,h.score]) }));
process.stdout.write(JSON.stringify(data));
"""

def embed(session, tokenizer, texts):
    out=[]
    for start in range(0,len(texts),16):
        enc=tokenizer.encode_batch(texts[start:start+16])
        tokens={k:np.asarray(v,dtype=np.int64) for k,v in {
          'input_ids':[x.ids for x in enc],
          'attention_mask':[x.attention_mask for x in enc],
          'token_type_ids':[x.type_ids for x in enc],
        }.items()}
        hidden=session.run([session.get_outputs()[0].name], {i.name:tokens[i.name] for i in session.get_inputs()})[0]
        mask=tokens['attention_mask'][...,None]
        mean=(hidden*mask).sum(axis=1)/np.maximum(1,mask.sum(axis=1))
        out.extend(mean/np.maximum(np.linalg.norm(mean,axis=1,keepdims=True),1e-9))
    return np.asarray(out)

def evaluate(data, ranked):
    answerable=correct=unknown=false=0
    mrr=ndcg=0.
    for d,ids in zip(data,ranked):
        if d['relevant'] is None:
            unknown+=1
            false+=bool(ids)
            continue
        answerable+=1
        if d['relevant'] in ids:
            r=ids.index(d['relevant'])+1
            correct+=r==1
            mrr+=1/r
            if r<=3:ndcg+=1/np.log2(r+1)
    return {'answerable':answerable,'top1':correct,'mrr':round(mrr/answerable,3),
            'ndcgAt3':round(ndcg/answerable,3),'abstention_cases':unknown,'false_answers':false}

def main():
    p=argparse.ArgumentParser()
    p.add_argument('--snapshot',type=Path,required=True)
    a=p.parse_args()
    started=time.perf_counter()
    for name,expected in MODEL_SHA256.items():
        with (a.snapshot/name).open('rb') as f:
            if hashlib.file_digest(f,'sha256').hexdigest()!=expected:
                p.error(f'Wrong pinned model hash: {name}')
    tokenizer=Tokenizer.from_file(str(a.snapshot/'tokenizer.json'))
    tokenizer.enable_truncation(max_length=160)
    tokenizer.enable_padding()
    opts=ort.SessionOptions()
    opts.intra_op_num_threads=2
    opts.inter_op_num_threads=1
    session=ort.InferenceSession(str(a.snapshot/'model.onnx'),sess_options=opts,providers=['CPUExecutionProvider'])
    data=json.loads(subprocess.check_output(['node','-e',JS_DATA],cwd=HERE,text=True))
    enc_started=time.perf_counter()
    units=[d['q'] for d in data]+[s['text'] for d in data for s in d['segments']]
    assert len(units)<=256 and all(len(x)<=1000 for x in units)
    lut=dict(zip(units,embed(session,tokenizer,units)))
    elapsed=time.perf_counter()-enc_started
    # Calibration uses only synthetic unrelated prompts paired with training segments.
    # Add a small margin to suppress accidental similarity; never tune to holdout.
    unrelated=['mineral density graph','carousel carousel horse','wedding flower weather',
               'calorie worksheet','photosynthesis rainfall log','magnetic south pole']
    uemb=embed(session,tokenizer,unrelated)
    tr=[d for d in data if d['split']=='train']
    cap = max(float(v @ lut[s['text']]) for d,v in zip(tr,uemb) for s in d['segments'])
    cutoff=min(.95,max(.34,cap+.04))
    lex=[];sem=[];hybrid=[];hold=[]
    for d in [d for d in data if d['split']=='holdout']:
        ids=[s['segmentId'] for s in d['segments']]
        sim={s['segmentId']:float(lut[d['q']]@lut[s['text']]) for s in d['segments']}
        raw=dict(d['lexical']);mx=max(raw.values(),default=1.0)
        lex.append(list(raw))
        sem.append(sorted([s for s in ids if sim[s]>=cutoff],key=lambda s:(-sim[s],s)))
        # This spike tests hybrid retrieval, not promotion: any added candidate still comes
        # only from the supplied authorized meeting's segments. No real store is connected.
        eligible=[s for s in ids if s in raw or sim[s]>=cutoff]
        hybrid.append(sorted(eligible,key=lambda s:(-(0.55*raw.get(s,0.0)/mx+0.45*max(0.0,sim[s])),s)))
        hold.append(d)
    print(json.dumps({'dimension':len(next(iter(lut.values()))),'embedded_inputs':len(units),
        'seconds_encode':round(elapsed,3),'seconds_total':round(time.perf_counter()-started,3),
        'calibrated_cutoff':round(cutoff,3),'lexical':evaluate(hold,lex),'semantic':evaluate(hold,sem),
        'hybrid':evaluate(hold,hybrid),'production_enabled':False},indent=2,allow_nan=False))
if __name__=='__main__':main()

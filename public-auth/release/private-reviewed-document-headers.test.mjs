import test from 'node:test';
import assert from 'node:assert/strict';
import {privateReviewedDocumentHeaders,privateReviewedDocumentRoutes} from './private-reviewed-document-headers.mjs';
const notes='https://videomeet-notes-rehearsal.onrender.com';
test('all admitted initial SPA documents carry one Notes form target regardless of internal navigation',()=>{
 for(const path of privateReviewedDocumentRoutes){
  const h=privateReviewedDocumentHeaders({method:'GET',path,notesReceiverReady:true});
  const policy=h['Content-Security-Policy'];
  assert.equal(h['Referrer-Policy'],'strict-origin');
  assert.equal(h['Cache-Control'],'no-store');
  const notesDirectives=policy.split(';').map(x=>x.trim()).filter(x=>x.includes(notes));
  assert.deepEqual(notesDirectives,["form-action 'self' "+notes]);
 }
});
test('disabled sender, API routes, model files, assets and non-GETs keep the closed policy',()=>{
 for(const [method,path,notesReceiverReady] of [
  ['GET','/screening/live',false],['GET','/screening/unknown',true],['POST','/screening/live',true],
  ['GET','/__caption-review/worker.mjs',true],['POST','/meeting-ai/speech/notes-review/prepare',true],
  ['GET','/__private-react-review/assets/index.js',true],
 ]){
  const h=privateReviewedDocumentHeaders({method,path,notesReceiverReady});
  assert.equal(h['Referrer-Policy'],'no-referrer');
  assert(!h['Content-Security-Policy'].includes(notes));
 }
});

// Small, deterministic search for already-authorized transcript segments.
const words=s=>s.toLowerCase().match(/[a-z0-9]+/g)||[];
const stop=new Set('a an and at by for from in of on or that the to was were is be will what did we'.split(' '));
// Small hand-auditable vocabulary; no model, embeddings, or external request.
const thesaurus=[
 ['book','reserve','schedule'],['tour','visit'],['museum','gallery'],
 ['send','forward','share'],['attachment','file','document'],
 ['confirm','verify','validate'],['budget','spend','funding'],
 ['cancel','abort','scrap'],['meeting','call','session']
];
const index=new Map(thesaurus.flatMap(g=>g.map(w=>[w,g])));
function searchLocal(query,docs,{expand=true}={}){
 if(typeof query!=='string'||!query.trim()) return [];
 const q=[...new Set(words(query).filter(w=>!stop.has(w)))];
 if(!q.length||!docs.length)return [];
 const rows=docs.map(d=>{
   const ws=words(d.text).filter(w=>!stop.has(w));
   const tf=new Map();
   for(const w of ws)tf.set(w,(tf.get(w)||0)+1);
   return {d,n:ws.length,tf};
 });
 const avg=rows.reduce((n,r)=>n+r.n,0)/rows.length||1;
 const alternatives=q.map(w=>expand?(index.get(w)||[w]).filter(x=>x===w||!q.includes(x)):[w]);
 const df=new Map();
 for(const term of new Set(alternatives.flat()))df.set(term,rows.filter(r=>r.tf.has(term)).length);
 function contribution(term,r){
   const tf=r.tf.get(term)||0;
   return Math.log(1+(rows.length-df.get(term)+.5)/(df.get(term)+.5))*tf*2.2/(tf+1.2*(.25+.75*r.n/avg));
 }
 return rows.flatMap(r=>{
   const exact=q.filter(w=>r.tf.has(w)).length;
   const matched=alternatives.filter(a=>a.some(w=>r.tf.has(w))).length;
   // Expansion-only candidates must match at least two distinct concepts.
   if(!exact&&(!expand||matched<2))return [];
   const score=q.reduce((n,w,i)=>n+Math.max(...alternatives[i].map(term=>contribution(term,r)*(term===w?1:.55))),0);
   return [{excerpt:r.d.text,source:{meetingId:r.d.meetingId,segmentId:r.d.segmentId},score}];
 }).sort((a,b)=>b.score-a.score||a.source.meetingId.localeCompare(b.source.meetingId)||a.source.segmentId.localeCompare(b.source.segmentId));
}
module.exports={searchLocal};

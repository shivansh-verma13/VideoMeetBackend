// Frozen synthetic cases. Distinct organizations, topics and IDs across train/holdout.
// Each case mixes directly relevant evidence with tempting but incomplete discussion.
const {evaluateGate}=require('./ranker-gate.cjs');
function example(id,q,expected,texts){
 return {q,relevant:expected===null?null:String(expected),segments:texts.map((text,i)=>({meetingId:id,segmentId:String(i),text}))};
}
const training=[
 example('train-museum','gallery tour date',1,['The gallery tour date may be Tuesday.','We agreed the gallery tour date is Thursday.','Action: bring the guest list.']),
 example('train-studio','brochure paper decision',1,['Brochure paper samples are thick.','We decided on matte paper for the brochure.','Action: check courier pickup.']),
 example('train-pantry','food pantry delivery boxes',0,['Action: order 20 delivery boxes for the food pantry.','Food pantry delivery boxes were discussed.','The truck was booked.']),
 example('train-library','library poster size',2,['The library poster size is open.','Action: move the meeting.','We agreed the library poster size is A3.']),
 example('train-fountain','water fountain inspection',0,['Action: Elena will confirm the fountain inspection date.','The water fountain inspection plan includes Elena.','The spare pipe is reserved.']),
 example('train-garden','community garden gate paint',1,['Community garden gate paint is still under review.','We decided to use green paint on the community garden gate.','Action: replace shovel handle.']),
];
const holdout=[
 example('hold-theatre','which theatre door sign',1,['The theatre door sign is due.','Theatre door sign: use the copper plate near the entrance.','We agreed to lock the store cupboard.']),
 example('hold-bridge','rubber expansion joint approved',2,['We did not approve the rubber expansion joint.','The eastern bridge is closed to freight.','Steel expansion joint approved instead of rubber.']),
 example('hold-workshop','what did we decide on the workshop paint',1,['Workshop paint swatches arrived.','For the workshop we chose plum paint.','We agreed to set a stool by the workshop paint table.']),
 example('hold-hearing','when is the hearing',0,['The hearing is Friday morning at ten.','The hearing date was up for discussion yesterday.','Action: print the slides.']),
 example('hold-ferry','cancel winter ferry launch',1,['Action: do not cancel the winter ferry launch.','Winter ferry launch remains scheduled. No cancellation.','We agreed to reprint the dock maps.']),
 example('hold-venue','follow up with the venue deposit',2,['The venue deposit was mentioned but nobody assigned a task.','We agreed to discuss the venue deposit next week.','Action: Priya will send the venue deposit receipt.']),
 example('hold-orchard','orchard harvesting picker',0,['Orchard harvesting picker is the blue lift.','Action: check the orchard fence.','The pallet was empty.']),
 example('hold-fabric','fibre coating decisions',null,['The bench height is 47 cm.','We chose timber joinery.','Add bulbs to the order.']),
 example('hold-calendar','acoustic insulation purchase',null,['Send the volunteer rota.','The welcome pack is approved.','Footpaths will reopen Tuesday.']),
];
function run(){return evaluateGate({training,holdout});}
if(require.main===module)process.stdout.write(JSON.stringify(run(),null,2)+'\n');
module.exports={training,holdout,run};

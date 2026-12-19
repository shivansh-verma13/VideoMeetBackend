// One durable, shared media window for the exact private rehearsal. Reserving
// the slot stores no accounts, credentials, audio, or transcript. The scoped
// staging collection expires it at the rehearsal deadline.
export function createPrivateReviewedMediaWindow({collection,endsAt,now=Date.now}) {
  const key=`private-reviewed-media-window:${endsAt}`;
  return async function reserve(target) {
    const valid=()=>Number.isSafeInteger(target)&&target%1000===0&&
      target>now()+30_000&&target<=Math.min(now()+300_000,endsAt);
    if(!valid())return null;
    const query={_id:key};
    let row=await collection.findOne(query);
    if(!row){
      if(!valid())return null;
      try {
        await collection.insertOne({_id:key,mediaEndsAt:target});
        row={mediaEndsAt:target};
      } catch(error) {
        if(error?.code!==11000)throw error;
        row=await collection.findOne(query);
      }
    }
    const expiry=row?.mediaEndsAt;
    return valid()&&Number.isSafeInteger(expiry)&&expiry%1000===0&&
      expiry>now()+30_000&&expiry<=target ? expiry : null;
  };
}

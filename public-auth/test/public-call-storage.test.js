import assert from "node:assert/strict";
import {randomUUID,createHash} from "node:crypto";
import test from "node:test";
import {openMongoAuthStore} from "../mongo-auth-store.js";

const fixtureUri=process.env.VIDEOMEET_TEST_MONGODB_URI;
test("disposable public Mongo shares two relay seats and consumes a proof once across independent clients",{
  skip:!fixtureUri,timeout:45_000,
},async t=>{
  assert.match(fixtureUri,/^mongodb:\/\/127\.0\.0\.1:\d+\/\?replicaSet=vmfixture$/);
  const uri=fixtureUri.replace("/?","/videomeet_public?");
  const first=await openMongoAuthStore(uri,{mode:"public"});
  t.after(()=>first.close());
  const second=await openMongoAuthStore(uri,{mode:"public"});
  t.after(()=>second.close());
  const pool=randomUUID();
  const ledger=await first.openPublicRelayLedger(pool),other=await second.openPublicRelayLedger(pool);
  const users=Array.from({length:3},()=>randomUUID());
  const reserves=await Promise.all(users.map((userId,i)=>(i%2?ledger:other).reserve({userId,slots:2,holdMs:60_000})));
  assert.equal(reserves.filter(Boolean).length,2);
  assert.equal(await other.reserve({userId:users[reserves.indexOf(true)],slots:3,holdMs:60_000}),false);
  const a=await first.openPublicSocketTicketStore(),b=await second.openPublicSocketTicketStore();
  const sessionKey=createHash("sha256").update(randomUUID()).digest("hex");
  const userId=users[reserves.indexOf(true)];
  const digest=string=>createHash("sha256").update(sessionKey+string).digest("hex");
  const now=Date.now();
  await a.replace({ticketHash:digest("old"),sessionKey,userId,expiresAt:now+20_000});
  await b.replace({ticketHash:digest("latest"),sessionKey,userId,expiresAt:now+20_000});
  assert.equal(await a.take(digest("old"),now),null);
  const spent=await Promise.all([a.take(digest("latest"),now),b.take(digest("latest"),now)]);
  assert.equal(spent.filter(Boolean).length,1);
  assert.deepEqual(spent.find(Boolean),{sessionKey,userId});
  await a.replace({ticketHash:digest("expiry"),sessionKey,userId,expiresAt:now+20_000});
  assert.equal(await b.take(digest("expiry"),now+20_000),null);
});

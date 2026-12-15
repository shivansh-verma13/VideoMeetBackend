import {timingSafeEqual} from 'node:crypto';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {publicAuthLaunchEnv} from './start-public-auth.js';
import {openMongoAuthStore} from '../mongo-auth-store.js';

const canonicalOrigin='https://videomeet-portfolio-accounts.onrender.com';
const fixtureName=/^vm-fixture-[a-f0-9]{8,32}$/;
const fixtureId=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const fields='expectedBase64,id,saltBase64,username';
const invalid=()=>Error('Public auth smoke fixture settings are invalid.');
function binary(value,length){
  if(typeof value!=='string'||value.length!==Math.ceil(length/3)*4)throw invalid();
  const result=Buffer.from(value,'base64');
  if(result.length!==length||result.toString('base64')!==value)throw invalid();
  return result;
}
function matches(existing,fixture){
  return existing?.user.id===fixture.id&&existing?.user.username===fixture.username&&
    Buffer.isBuffer(existing.salt)&&existing.salt.length===fixture.salt.length&&timingSafeEqual(existing.salt,fixture.salt)&&
    Buffer.isBuffer(existing.expected)&&existing.expected.length===fixture.expected.length&&timingSafeEqual(existing.expected,fixture.expected);
}
export async function seedPublicAuthSmoke(env,openStore=openMongoAuthStore){
  if(env.VIDEOMEET_PUBLIC_AUTH_SMOKE_ONCE!=='seed-fixture'||
      env.VIDEOMEET_AUTH_ORIGIN!==canonicalOrigin||env.VIDEOMEET_PUBLIC_SIGNUP!=='false')throw invalid();
  publicAuthLaunchEnv(env);
  const raw=env.VIDEOMEET_PUBLIC_AUTH_SMOKE_FIXTURE;
  if(typeof raw!=='string'||raw.length>600)throw invalid();
  let row;
  try {row=JSON.parse(raw);} catch {throw invalid();}
  if(!row||Array.isArray(row)||Object.keys(row).sort().join(',')!==fields||
    typeof row.username!=='string'||!fixtureName.test(row.username)||typeof row.id!=='string'||!fixtureId.test(row.id))throw invalid();
  const fixture={username:row.username,id:row.id,salt:binary(row.saltBase64,16),expected:binary(row.expectedBase64,64)};
  const store=await openStore(env.VIDEOMEET_PUBLIC_MONGODB_URI,{mode:'public'});
  try{
    const prior=await store.account(fixture.username);
    if(prior){
      if(!matches(prior,fixture))throw Error('Public auth smoke fixture conflicts with an existing record.');
      return 'already-present';
    }
    let created;
    try{created=await store.signup(fixture.username,fixture.username,fixture.salt,fixture.expected,fixture.id);}
    catch(error){if(error?.code!==11000)throw error;}
    const current=await store.account(fixture.username);
    if(!matches(current,fixture))throw Error('Public auth smoke fixture could not be verified after seeding.');
    return created?'seeded':'already-present';
  } finally {await store.close();}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  try {
    await seedPublicAuthSmoke(process.env);
    console.log('Public auth smoke fixture verified.');
  } catch {
    console.error('Public auth smoke seed refused or failed. Check isolated fixture settings.');
    process.exitCode=1;
  }
}

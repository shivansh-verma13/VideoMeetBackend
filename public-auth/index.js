import {resolve} from 'node:path';
import {createVideoMeetServer,readVideoMeetConfig} from './server.js';
import {openMongoAuthStore} from './mongo-auth-store.js';

// Only the public account service can run here; no beta runtime, relay provider,
// private storage, or signaling admission is constructed by this entrypoint.
const config=readVideoMeetConfig();
if(config.auth?.mongoMode!=='public'||!config.auth.secure||config.uiDir!==resolve('ui')) {
  throw new Error('Public auth-only service requires isolated Mongo and the approved UI.');
}
let authStore;
try {
  authStore=await openMongoAuthStore(config.auth.mongoUri,{mode:'public'});
  if (config.netlifyProxyMisconfigured) console.warn("VideoMeet Netlify account ingress is disabled: invalid configuration. Direct account ingress remains available.");
  const runtime=createVideoMeetServer(config,{authStore});
  runtime.server.listen(Number(process.env.PORT||5000),'0.0.0.0',()=>console.log('VideoMeet public auth-only service listening.'));
  for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>runtime.close());
} catch {
  await authStore?.close();
  throw new Error('VideoMeet public auth-only startup failed.');
}

import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {readVideoMeetConfig} from '../server.js';

export function publicAuthLaunchEnv(env, root=process.cwd()){
  const invalid = () => Error('Invalid public auth-only launch settings. Check isolated public DB, HTTPS origin, and required UI bundle.');
  for(const [key,value] of Object.entries(env)){
    if(!value) continue;
    if(key==='VIDEOMEET_STAGING_MONGODB_URI'||key==='VIDEOMEET_AUTH_DB_PATH'||key.startsWith('VIDEOMEET_BETA_')||
      ((key==='VIDEOMEET_INVITE_BETA'||key==='VIDEOMEET_ALLOW_INSECURE_LOOPBACK')&&value!=='false')) throw invalid();
  }
  const uiDir=resolve(root,'ui');
  if(env.VIDEOMEET_UI_DIR && resolve(root,env.VIDEOMEET_UI_DIR)!==uiDir)throw invalid();
  const settings={...env,VIDEOMEET_UI_DIR:uiDir,VIDEOMEET_INVITE_BETA:'false',VIDEOMEET_ALLOW_INSECURE_LOOPBACK:'false',
    VIDEOMEET_PUBLIC_SIGNUP:env.VIDEOMEET_PUBLIC_SIGNUP??'false'};
  if(!['true','false'].includes(settings.VIDEOMEET_PUBLIC_SIGNUP))throw invalid();
  let config;
  try{config=readVideoMeetConfig(settings);}catch{throw invalid();}
  if(!config.auth?.secure||config.auth.mongoMode!=='public')throw invalid();
  return settings;
}

if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  try {
    Object.assign(process.env,publicAuthLaunchEnv(process.env));
    await import('../index.js');
  } catch {
    console.error('Public VideoMeet start failed. Check the auth-only configuration and generated UI.');
    process.exitCode=1;
  }
}

import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {publicAuthLaunchEnv} from './start-public-auth.js';
const synthetic={VIDEOMEET_AUTH_ENABLED:'true',VIDEOMEET_AUTH_ORIGIN:'https://fictional-video.example.test',VIDEOMEET_PUBLIC_MONGODB_URI:'mongodb+srv://fixture:password@fictional.mongodb.net/videomeet_public'};
test('auth-only start requires isolated public HTTPS storage and defaults signup off',()=>{
  const selected=publicAuthLaunchEnv(synthetic,process.cwd());
  assert.equal(selected.VIDEOMEET_PUBLIC_SIGNUP,'false');
  assert.equal(selected.VIDEOMEET_INVITE_BETA,'false');
  assert.equal(selected.VIDEOMEET_UI_DIR,resolve('ui'));
  assert.equal(publicAuthLaunchEnv({...synthetic,VIDEOMEET_PUBLIC_SIGNUP:'true'}).VIDEOMEET_PUBLIC_SIGNUP,'true');
  for (const invalid of [
    {VIDEOMEET_AUTH_ENABLED:'false'},
    {VIDEOMEET_AUTH_ORIGIN:'http://127.0.0.1:3456'},
    {VIDEOMEET_STAGING_MONGODB_URI:'mongodb+srv://never-inherit.mongodb.net/'},
    {VIDEOMEET_AUTH_DB_PATH:'/fiction'},
    {VIDEOMEET_INVITE_BETA:'true'},
    {VIDEOMEET_BETA_METERED_KEY:'fictional-never-usable'},
    {VIDEOMEET_UI_DIR:'/some-other-directory'},
    {VIDEOMEET_PUBLIC_MONGODB_URI:'mongodb+srv://fixture:password@fictional.mongodb.net/videomeet_staging'},
  ]) assert.throws(()=>publicAuthLaunchEnv({...synthetic,...invalid}),/Invalid public auth-only/);
});

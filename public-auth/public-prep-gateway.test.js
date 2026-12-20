import assert from "node:assert/strict";
import { createHmac, scryptSync } from "node:crypto";
import { request } from "node:http";
import test from "node:test";
import { openAuthStore } from "./auth-store.js";
import { createVideoMeetServer, readVideoMeetConfig } from "./server.js";

const direct = "https://render-account.example.test";
const browser = "https://videomeeet.netlify.app";
const signedSite = "https://fixture-video.netlify.app";
const secret = "fictional-test-proxy-secret-never-deploy";
const siteId = "a8384fe9-4bf2-4424-aa5d-4054b56cf124";
const password = "fictional-test-password-never-deploy";
const username = "fixture-pilot";
const salt = Buffer.alloc(16, 6);
const env = {
  VIDEOMEET_AUTH_ENABLED: "true",
  VIDEOMEET_AUTH_ORIGIN: direct,
  VIDEOMEET_PUBLIC_MONGODB_URI: "mongodb+srv://fixture:fixture@isolated.mongodb.net/videomeet_public",
  VIDEOMEET_PUBLIC_SIGNUP: "true",
  VIDEOMEET_NETLIFY_PROXY_ENABLED: "true",
  VIDEOMEET_NETLIFY_BROWSER_ORIGIN: browser,
  VIDEOMEET_NETLIFY_SIGNED_SITE_URL: signedSite,
  VIDEOMEET_NETLIFY_UPSTREAM_ORIGIN: direct,
  VIDEOMEET_NETLIFY_SITE_ID: siteId,
  VIDEOMEET_NETLIFY_PROXY_SECRET: secret,
};

const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
const epoch = 1765840000000;
function sign(claims = {}, header = { alg: "HS256" }, key = secret) {
  const message = encode(header) + "." + encode({ iss: "netlify", exp: epoch / 1000 + 600,
    deploy_context: "production", netlify_id: siteId, site_url: signedSite, ...claims });
  return message + "." + createHmac("sha256", key).update(message).digest("base64url");
}

async function setup(t, publicMeetingPrep) {
  const config=readVideoMeetConfig(env);
  const store = openAuthStore();
  await store.signup(username, username, salt, scryptSync(password, salt, 64));
  const runtime = createVideoMeetServer(config, { publicMeetingPrep, authStore: store, now: () => epoch });
  await new Promise(resolve => runtime.server.listen(0, "127.0.0.1", resolve));
  t.after(() => runtime.close());
  return (path, { method = "GET", headers = {}, body = null } = {}) => new Promise((resolve, reject) => {
    const payload = body && JSON.stringify(body);
    const req = request({ host: "127.0.0.1", port: runtime.server.address().port, path, method,
      headers: { Host: new URL(direct).host, ...(body && { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }), ...headers },
    }, res => {
      let result = "";
      res.setEncoding("utf8");
      res.on("data", chunk => result += chunk);
      res.on("end", () => resolve({status: res.statusCode, headers:res.headers, result}));
    });
    req.on("error", reject);
    req.end(payload || undefined);
  });
}
const proxyHeaders = { Origin: browser, "Sec-Fetch-Site": "same-origin", "x-nf-sign": sign() };
const postLogin = headers => ({ method: "POST", headers, body: { username, password } });


const path="/netlify/meeting-ai/speech/retained-answer",body={question:"Who owns the gallery QR sign?"};
test("public signed routes don't expose meeting prep without an injected ready source",async t=>{
 const api=await setup(t);
 const r=await api(path,{method:"POST",body,headers:proxyHeaders});
 assert.equal(r.status,404);
 assert.equal(r.headers["cache-control"],"no-store");
});
test("real public session binds the principal; only one signed read route is exposed",async t=>{
 let calls=0,enabled=true,actor;
 const api=await setup(t,{enabled:true,tenantId:"fictional_test_tenant",available:()=>enabled,
  ledger:{
    async locateRecentReviewedMeetings(identity,limit){calls++;assert.equal(limit,6);
      assert.deepEqual(identity,{tenantId:"fictional_test_tenant",accountId:actor});
      return [{tenantId:"fictional_test_tenant",roomId:"older",epoch:"g",revision:2}];},
    async readFinalizedSpeech(identity,scope){
      assert.equal(identity.accountId,actor);assert.deepEqual(scope,{roomId:"older",epoch:"g",revision:2});
      return {segments:[{segmentId:"one",speakerId:actor,text:"Inez owns the gallery QR sign."}]};
    },
  }});
 const login=await api("/netlify/auth/login",postLogin(proxyHeaders));assert.equal(login.status,200);
 actor=JSON.parse(login.result).user.id;
 const Cookie=login.headers["set-cookie"][0].split(";")[0];
 const verified={...proxyHeaders,Cookie};
 const signed=await api(path,{method:"POST",body,headers:verified});
 assert.equal(signed.status,200);
 assert.equal(signed.headers["cache-control"],"no-store");
 assert.equal(JSON.parse(signed.result).status,"cited_excerpts");
 assert.equal(JSON.parse(signed.result).body[0].text,"Inez owns the gallery QR sign.");
 assert.equal(JSON.parse(signed.result).evidence[0].ref.meetingId,"older");
 assert.equal((await api(path,{method:"POST",body,headers:{...verified,"x-nf-sign":""}})).status,403);
 assert.equal((await api(path,{method:"POST",body,headers:proxyHeaders})).status,401);
 assert.equal((await api(path,{method:"POST",body:{...body,accountId:"another"},headers:verified})).status,400);
 assert.equal((await api(path,{method:"GET",headers:verified})).status,404);
 assert.equal((await api(path+"/anything",{method:"POST",body,headers:verified})).status,404);
 assert.equal((await api("/netlify/meeting-ai/speech/review-confirm",{method:"POST",body,headers:verified})).status,404);
 enabled=false;
 assert.equal((await api(path,{method:"POST",body,headers:verified})).status,404);
 assert.equal(calls,1);
});

import assert from "node:assert/strict";
import test from "node:test";
import {readFile} from "node:fs/promises";
import {request} from "node:http";
import {once} from "node:events";
import {join} from "node:path";
import {pathToFileURL} from "node:url";
import {randomBytes,scryptSync} from "node:crypto";
import {openPrivateNotesSender} from "../start-private-notes-sender.mjs";

const {VIDEOMEET_TEST_PLAYWRIGHT_PATH,VIDEOMEET_TEST_CHROME_PATH,VIDEOMEET_TEST_NOTES_REHEARSAL_ROOT}=process.env;
const vmOrigin="https://videomeet-ai-staging.onrender.com",notesOrigin="https://videomeet-notes-rehearsal.onrender.com";
const eligible=!!(VIDEOMEET_TEST_PLAYWRIGHT_PATH&&VIDEOMEET_TEST_CHROME_PATH&&VIDEOMEET_TEST_NOTES_REHEARSAL_ROOT);
const random=length=>randomBytes(length).toString("hex");

test("Chromium opens the actual Notes popup and delivers proof across exact origins, without Notes sign-in or save",{skip:!eligible,timeout:45000},async t=>{
  const {chromium}=await import(pathToFileURL(VIDEOMEET_TEST_PLAYWRIGHT_PATH));
  const assets=Object.fromEntries(await Promise.all(["popup.html","popup.js"].map(async name=>
    [name,await readFile(join(VIDEOMEET_TEST_NOTES_REHEARSAL_ROOT,"staging","notes-review",name),"utf8")])));
  const secret=randomBytes(24).toString("base64url"),proof=randomBytes(32).toString("base64url");
  const scrypt=()=>{const salt=randomBytes(16);return salt.toString("hex")+":"+scryptSync(secret,salt,64).toString("hex");};
  const deadline=Date.now()+180_000;
  let prepares=0,previews=0;
  // Only receiver prepare is substituted in this browser check. The paired
  // server test exercises the real signed Notes prepare/read contract separately.
  const vm=await openPrivateNotesSender({
    RENDER:"true",RENDER_SERVICE_ID:"srv-dch86dmc6qcc73bsbqd0",RENDER_EXTERNAL_HOSTNAME:new URL(vmOrigin).host,
    RENDER_EXTERNAL_URL:vmOrigin,NOTES_REVIEW_RECEIVER_ORIGIN:notesOrigin,
    NOTES_REVIEW_RECEIVER_SERVICE_ID:"srv-dchrjlgn74is73aqcofg",NOTES_REVIEW_SENDER_ENABLED:"true",
    NOTES_REVIEW_EXPIRES_AT:String(deadline),NOTES_REVIEW_PREPARE_KEY:random(32),NOTES_REVIEW_READ_KEY:random(32),
    NOTES_REVIEW_VM_HOST_SCRYPT:scrypt(),NOTES_REVIEW_VM_GUEST_SCRYPT:scrypt(),
  },{async fetcher(url,init){
    assert.equal(new URL(url).origin,notesOrigin);
    assert.equal(new URL(url).pathname,"/internal/fictional-notes-v1/notes/prepare");
    assert.equal(init.redirect,"error");
    prepares++;
    return Response.json({proof,consentUrl:notesOrigin+"/export/meeting",expiresAt:deadline-30_000});
  }});
  vm.server.listen(0,"127.0.0.1");
  t.after(()=>vm.close());
  await once(vm.server,"listening");

  const browser=await chromium.launch({executablePath:VIDEOMEET_TEST_CHROME_PATH,args:["--no-sandbox","--disable-dev-shm-usage","--no-zygote"]});
  t.after(()=>browser.close());
  const context=await browser.newContext();
  const requested=[],logs=[],localStatus=[];
  context.on("page",page=>page.on("console",entry=>logs.push(entry.text())));
  await context.route("**/*",async route=>{
    const req=route.request(),url=new URL(req.url());requested.push(url.href);
    if(url.origin===vmOrigin){
      const incoming=await req.allHeaders(),{host:_host,"content-length":_size,...headers}=incoming;
      // CDP fulfillment omits Fetch Metadata. Restore this test-only value only
      // when the real browser Origin, source document and target all coincide.
      if(req.method()==="POST" && !headers["sec-fetch-site"] && headers.origin===vmOrigin &&
          new URL(req.frame().url()).origin===vmOrigin)headers["sec-fetch-site"]="same-origin";
      const result=await new Promise((finish,reject)=>{
        const outbound=request({hostname:"127.0.0.1",port:vm.server.address().port,method:req.method(),
          path:url.pathname+url.search,headers:{...headers,host:url.host}},response=>{
          const parts=[];response.on("data",chunk=>parts.push(chunk));
          response.on("end",()=>finish({status:response.statusCode,headers:response.headers,body:Buffer.concat(parts)}));
        });
        outbound.on("error",reject);outbound.end(req.postData());
      });
      localStatus.push({path:url.pathname,status:result.status,method:req.method(),origin:!!headers.origin,site:headers["sec-fetch-site"]??null,cookie:!!headers.cookie});
      const safeHeaders=Object.fromEntries(Object.entries(result.headers)
        .filter(([name])=>name!=="connection"&&name!=="transfer-encoding")
        .map(([name,value])=>[name,Array.isArray(value)?value[0]:value]));
      return route.fulfill({status:result.status,headers:safeHeaders,body:result.body});
    }
    if(url.origin===notesOrigin){
      if(url.pathname==="/export/meeting")return route.fulfill({status:200,contentType:"text/html",body:assets["popup.html"],
        headers:{"Content-Security-Policy":"default-src 'none'; script-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"}});
      if(url.pathname==="/rehearsal/popup.js")return route.fulfill({status:200,contentType:"application/javascript",body:assets["popup.js"]});
      if(url.pathname==="/notepad/notes-export/preview"){
        assert.equal(req.method(),"POST");
        assert.deepEqual(req.postDataJSON(),{proof});
        previews++;
        return route.fulfill({status:401,contentType:"application/json",body:"{}"});
      }
    }
    return route.abort();
  });
  const page=await context.newPage();
  await page.goto(vmOrigin+"/notes-rehearsal");
  await page.getByLabel("VideoMeet password").fill(secret);
  await page.getByRole("button",{name:"Sign in to VideoMeet"}).click();
  try{await page.getByText(/fictional project Orchard/).waitFor({timeout:8000});}
  catch(error){
    const ui=await page.locator("#status").textContent();
    throw Error("Local browser fixture did not show the recap: "+JSON.stringify({ui,localStatus,
      browserHasCookie:(await context.cookies(vmOrigin)).some(cookie=>cookie.name==="__Host-videomeet_session")}),{cause:error});
  }
  assert.equal(context.pages().length,1);
  await page.getByRole("button",{name:"Approve this recap"}).click();
  await page.getByRole("button",{name:"Allow this recap to be sent to Notes"}).click();
  const opened=page.waitForEvent("popup");
  await page.getByRole("button",{name:"Open Notes to review and save"}).click();
  const popup=await opened;
  await popup.getByText("Sign in separately to Notes to review this recap.",{exact:true}).waitFor();
  assert.equal(popup.url(),notesOrigin+"/export/meeting");
  assert.equal(prepares,1);
  assert.equal(previews,1);
  assert.equal(requested.some(url=>url.includes(proof)),false);
  assert.equal(logs.some(line=>line.includes(proof)||line.includes(secret)),false);
  assert.equal(requested.some(url=>url.includes("/notes-export/confirm")),false);
  await page.getByRole("button",{name:"Close the Notes window"}).click();
  assert.equal(popup.isClosed(),true);
});

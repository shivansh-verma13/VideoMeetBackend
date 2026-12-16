import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { createVideoMeetServer, readVideoMeetConfig } from "../../public-auth/server.js";
import { createFictionalWorkspaceExport } from "./fictional-workspace-export.mjs";

test("real signed-in workspace route makes a consent-gated MCP call to the existing Notes receiver", { timeout: 20000 }, async t => {
  const notes = path => import(pathToFileURL(resolve(process.env.VIDEOMEET_NOTES_BRIDGE_ROOT, "meeting-note", path)).href);
  const [{ createMeetingNoteReceiver }, { createMeetingDelegation }] = await Promise.all([
    notes("receiver.js"), notes("delegation.js"),
  ]);
  const dir = await mkdtemp(join(tmpdir(), "videomeet-workspace-mcp-"));
  const portHold = createServer().listen(0, "127.0.0.1");
  await once(portHold, "listening");
  const port = portHold.address().port;
  await new Promise(done => portHold.close(done));
  const origin = "http://127.0.0.1:" + port;
  const config = readVideoMeetConfig({ VIDEOMEET_AUTH_ENABLED: "true", VIDEOMEET_ALLOW_INSECURE_LOOPBACK: "true",
    VIDEOMEET_AUTH_ORIGIN: origin, VIDEOMEET_AUTH_DB_PATH: join(dir, "fixture.sqlite") });
  let runtime, browser;
  if (process.env.VIDEOMEET_AI_WEB_BUILD) config.uiDir = resolve(process.env.VIDEOMEET_AI_WEB_BUILD);
  t.after(async () => { await browser?.close(); await runtime?.close(); await rm(dir, {recursive:true, force:true}); });
  async function boot(options) {
    runtime = createVideoMeetServer(config, options);
    runtime.server.listen(port, "127.0.0.1");
    await once(runtime.server, "listening");
  }
  const post = (path, data, cookie, source = origin) => fetch(origin + path, {
    method: "POST", headers: { Connection: "close", Origin: source, "Content-Type": "application/json",
      ...(cookie && { Cookie: cookie }) }, body: JSON.stringify(data),
  });
  const ai = (action, data, actor, source) => post("/auth/meeting-ai/" + action, data, actor?.cookie, source);
  async function step(action, data, actor) {
    const response = await ai(action, data, actor);
    assert.equal(response.status, 200, action + ": " + (response.ok ? "" : await response.text()));
    return (await response.json()).result;
  }
  await boot();
  async function add(username) {
    const response = await post("/auth/signup", { username, password: "disposable fictional passphrase" });
    assert.equal(response.status, 201);
    return { id: (await response.json()).user.id, cookie: response.headers.get("set-cookie").split(";")[0] };
  }
  const host = await add("fixture-mcp-host");
  const guest = await add("fixture-mcp-guest");
  const other = await add("fixture-mcp-other");
  const fixture = { ownerId: host.id, participants: [host.id, guest.id], current: {
    dataset: "fictional", revision: 3,
    segments: [{ meetingId: "fixture-room", segmentId: "funding", text: "Action: verify funding before Friday." }],
  } };
  const adapter = createFictionalWorkspaceExport({ ownerId: host.id, notesId: "fixture-different-notes-owner",
    consentConfirmed: true, createMeetingNoteReceiver, createMeetingDelegation });
  const unlinked = createFictionalWorkspaceExport({ ownerId: host.id, notesId: "fixture-different-notes-owner",
    consentConfirmed: false, createMeetingNoteReceiver, createMeetingDelegation });
  assert.throws(() => createVideoMeetServer(config, { fictionalNotesExporter: adapter.exportApproved }), /requires a local fictional/);
  assert.equal((await ai("notes-export", {}, host)).status, 404);
  await runtime.close();
  runtime = null;
  let available = false;
  await boot({ meetingAIFixture: fixture, fictionalNotesExporter: input =>
    (available ? adapter : unlinked).exportApproved(input) });
  assert.equal((await post("/netlify/auth/meeting-ai/notes-export", {}, host.cookie)).status, 404);
  await step("consent", { decision: true }, host);
  await step("consent", { decision: true }, guest);
  await step("start", {}, host);
  await step("advanceFixture", {}, host);
  await step("end", {}, host);
  const { proposal } = await step("draft", { query: "verify funding" }, host);
  let copy = { proposalId: proposal.proposalId, confirmation: "copy-fictional-follow-up" };
  assert.equal((await ai("notes-export", copy, host)).status, 409, "draft alone cannot write");
  assert.equal((await ai("notes-export", copy, null)).status, 401);
  assert.equal((await ai("notes-export", copy, guest)).status, 403);
  assert.equal((await ai("notes-export", copy, other)).status, 403);
  assert.equal((await ai("notes-export", copy, host, "https://elsewhere.invalid")).status, 403);
  const approval = await step("approve", { proposalId: proposal.proposalId, approved: true }, host);
  assert.equal(approval.status, "approved_for_preview");
  assert.equal(approval.saved, false);
  assert.deepEqual(adapter.fixtureNotes(), [], "preview approval alone does not call the writer");
  assert.equal((await ai("notes-export", {...copy, ownerId: host.id}, host)).status, 400);
  assert.equal((await ai("notes-export", {proposalId: proposal.proposalId}, host)).status, 400);
  assert.equal((await ai("notes-export", copy, host)).status, 503, "separate Notes link mandatory");
  assert.equal(unlinked.fixtureNotes().length, 0);
  available = true;
  let first;
  if (config.uiDir) {
    const require = createRequire(import.meta.url);
    const { chromium } = require(process.env.VIDEOMEET_PLAYWRIGHT_PACKAGE || "playwright");
    let launchOptions = {};
    if (process.env.VIDEOMEET_CHROMIUM_PACKAGE) {
      const spare = require(process.env.VIDEOMEET_CHROMIUM_PACKAGE).default;
      launchOptions = { executablePath: await spare.executablePath(),
        args: spare.args.filter(arg => !/^--(?:allow-running-insecure-content|disable-web-security)/.test(arg)) };
    }
    browser = await chromium.launch(launchOptions);
    const page = await browser.newPage({ serviceWorkers: "block" });
    page.setDefaultTimeout(7000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.goto(origin + "/screening/sign-in");
    await page.getByLabel("Username").fill("fixture-mcp-host");
    await page.getByLabel("Password", {exact:true}).fill("disposable fictional passphrase");
    const response = page.waitForResponse(reply => reply.url() === origin + "/auth/login" && reply.ok());
    await page.getByRole("button", {name:"Sign in to VideoMeet",exact:true}).click();
    await response;
    await page.getByRole("link", {name:"Open my workspace",exact:true}).click();
    await page.getByRole("heading", {name:"Meeting AI pilot"}).waitFor();
    await page.getByLabel("Question about the fictional meeting").fill("verify funding");
    await page.getByRole("button", {name:"Draft a follow-up for review"}).click();
    await page.getByRole("article", {name:"Follow-up draft"}).waitFor();
    assert.equal(await page.getByRole("button", {name:"Rehearse Save to Notes"}).count(), 0);
    const request = page.waitForRequest(item => item.url() === origin + "/auth/meeting-ai/approve");
    await page.getByRole("button", {name:"Approve preview only"}).click();
    copy = { ...copy, proposalId: (await request).postDataJSON().proposalId };
    await page.getByRole("article", {name:"Approved follow-up preview"}).waitFor();
    assert.equal(adapter.fixtureNotes().length, 0, "browser approval is preview-only");
    const openNotes = () => page.getByRole("button", {name:"Rehearse Save to Notes"}).click();
    const notesRequests = [];
    page.on("request", request => {
      if (request.url() === origin + "/auth/meeting-ai/notes-export") notesRequests.push(request.postDataJSON());
    });
    await openNotes();
    await page.getByRole("button", {name:"Cancel fictional copy"}).click();
    assert.deepEqual(notesRequests, []);
    assert.equal(adapter.fixtureNotes().length, 0);
    await openNotes();
    const receiptResponse = page.waitForResponse(reply => reply.url() === origin + "/auth/meeting-ai/notes-export");
    await page.getByRole("button", {name:"Confirm fictional copy"}).click();
    const completed = await receiptResponse;
    assert.equal(completed.status(), 200);
    first = (await completed.json()).result;
    await page.getByText("Fictional receipt fixture-note-1. No real note was saved.", {exact:true}).waitFor();
    assert.deepEqual(notesRequests, [copy]);
    assert.deepEqual(errors, []);
  } else {
    first = await step("notes-export", copy, host);
  }
  assert.deepEqual(first, {
    noteId: "fixture-note-1", url: "https://notes.example.test/notes?note=fixture-note-1",
    mode: "fictional", saved: false, fixtureReceipt: true,
  });
  for (const actual of await Promise.all(Array.from({ length: 5 }, () => step("notes-export", copy, host)))) {
    assert.deepEqual(actual, first);
  }
  const [note] = adapter.fixtureNotes();
  assert.equal(adapter.fixtureNotes().length, 1);
  assert.equal(note.draft.body, "verify funding before Friday.");
  assert.deepEqual(note.draft.sources, [{meetingId: "fixture-room", segmentId: "funding"}]);
  await step("consent", { decision: false }, guest);
  assert.equal((await ai("notes-export", copy, host)).status, 409, "withdrawn consent prevents even retries");
  assert.equal(adapter.fixtureNotes().length, 1);
});

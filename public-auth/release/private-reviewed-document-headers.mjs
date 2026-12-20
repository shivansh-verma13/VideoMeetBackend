// An SPA keeps the policy of its initial document across internal navigation.
// Only these three private document routes share the approved Notes form target.
// No API, asset, or disabled-rehearsal response may use that target.
export const privateReviewedDocumentRoutes=new Set([
  "/screening/sign-in","/screening/live","/screening/my-workspace",
]);
const basePolicy="default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' wss://videomeet-ai-staging.onrender.com; frame-ancestors 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' blob:; worker-src 'self'; form-action 'self'";
const privateNotes="https://videomeet-notes-rehearsal.onrender.com";
export function privateReviewedDocumentHeaders({method,path,notesReceiverReady}={}){
  const notesForm=notesReceiverReady===true&&method==="GET"&&privateReviewedDocumentRoutes.has(path);
  return {
    "Cache-Control":"no-store","X-Content-Type-Options":"nosniff",
    "Referrer-Policy":notesForm?"strict-origin":"no-referrer",
    "Content-Security-Policy":basePolicy+(notesForm?" "+privateNotes:"")+"; base-uri 'none'",
  };
}

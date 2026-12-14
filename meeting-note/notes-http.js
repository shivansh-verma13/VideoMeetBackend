export function notesHttpTransport({endpoint, getDelegation, fetchImpl=fetch}) {
  const url = new URL(endpoint);
  if (url.username || url.password || url.search || url.hash ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1'))) throw new Error('INVALID_ENDPOINT');
  return async (payload,{principal,idempotencyKey})=>{
    const token = await getDelegation(principal);
    if (!token) throw new Error('AUTH_REQUIRED');
    const r=await fetchImpl(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(5000),headers:{authorization:'Bearer '+token,'content-type':'application/json','idempotency-key':idempotencyKey},body:JSON.stringify(payload)});
    if (!r.ok) throw new Error('NOTES_HTTP_'+r.status);
    return r.json();
  };
}

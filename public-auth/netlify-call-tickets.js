import {createHash,randomBytes} from "node:crypto";

export const CALL_BROWSER_ORIGIN = "https://videomeeet.netlify.app";
const TTL_MS=20_000;
const cookieName="__Host-videomeet_session";
const digest=value=>createHash("sha256").update(value).digest("hex");

// The same digest the auth store uses as its session key.
export function sessionKeyFromCookie(req,name) {
  const values=(req.headers.cookie??"").split(";").map(v=>v.trim())
    .filter(v=>v.startsWith(name+"=")).map(v=>v.slice(name.length+1));
  return values.length === 1 && /^[a-f0-9]{64}$/.test(values[0]) ? digest(values[0]) : null;
}
export const netlifyCallSessionKey=req=>sessionKeyFromCookie(req,cookieName);
export const localCallSessionKey=req=>sessionKeyFromCookie(req,"videomeet_session");

export function createNetlifyCallTickets({store, session, canSignal, now=Date.now}) {
  if (typeof store?.replace !== "function" || typeof store?.take !== "function" ||
    typeof session !== "function" || typeof canSignal !== "function") throw Error("Public signaling tickets require session, lease and ticket stores.");
  async function valid(binding) {
    if (!binding) return false;
    try {
      const user=await session(binding.sessionKey,now());
      return user?.id===binding.userId && (await canSignal(binding.userId))===true;
    } catch { return false; }
  }
  return {
    valid,
    async mint(req) {
      const key=netlifyCallSessionKey(req);
      if (!key) return {status:401,code:"sign_in_required"};
      try {
        const user=await session(key,now());
        if (!user?.id) return {status:401,code:"sign_in_required"};
        if (await canSignal(user.id)!==true) return {status:403,code:"relay_not_ready"};
        const ticket=randomBytes(32).toString("base64url");
        const expiresAt=now()+TTL_MS;
        // No clear-text ticket or browser cookie in the data store.
        await store.replace({ticketHash:digest(ticket),sessionKey:key,userId:user.id,expiresAt});
        return {status:200,ticket,expiresAt};
      } catch { return {status:503,code:"relay_unavailable"}; }
    },
    async consume(proof) {
      if (typeof proof!=="string" || !/^[a-zA-Z0-9_-]{43}$/.test(proof)) return null;
      try {
        // Atomic delete enforces one use even across processes; shared clock TTL
        // also applies explicitly in the query rather than relying on TTL cleanup.
        const binding=await store.take(digest(proof),now());
        return binding && await valid(binding) ? binding : null;
      } catch { return null; }
    },
  };
}

export async function openNetlifyTicketStore(collection) {
  await collection.createIndex({expiresAt:1},{expireAfterSeconds:0});
  await collection.createIndex({ticketHash:1},{unique:true});
  const writeConcern={w:"majority"};
  return {
    replace({ticketHash,sessionKey,userId,expiresAt}) {
      return collection.replaceOne({_id:sessionKey},{
        _id:sessionKey,ticketHash,userId,expiresAt:new Date(expiresAt),
      },{upsert:true,writeConcern});
    },
    async take(ticketHash,time) {
      const row=await collection.findOneAndDelete({ticketHash,expiresAt:{$gt:new Date(time)}},{writeConcern});
      return row ? {sessionKey:row._id,userId:row.userId} : null;
    },
  };
}

export function isDirectNetlifyWebSocket(req,upstreamHost) {
  if (req.method!=="GET" || req.headers.host!==upstreamHost || req.headers.origin!==CALL_BROWSER_ORIGIN ||
      req.headers.upgrade?.toLowerCase()!=="websocket") return false;
  try {
    const url=new URL(req.url,"https://fixture.invalid");
    const q=url.searchParams;
    // No credentials in URLs, no polling/upgrade from an existing Engine SID.
    return [...q.keys()].length===2 && q.get("EIO")==="4" && q.get("transport")==="websocket";
  } catch { return false; }
}


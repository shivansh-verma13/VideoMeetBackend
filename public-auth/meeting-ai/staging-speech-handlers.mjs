import { createSpeechCitedAnswer } from "./speech-cited-answer.mjs";

const id = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const keys = (value, names) => value && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));

// Mount only in a fictional review app, with a small JSON body parser and a
// server-owned current call resolver. There is no production registration here.
export function createStagingSpeechHandlers({
  enabled = false, fictionalOnly = false, sameOrigin, sessionUser, resolveCurrent, ledger, hybrid,
} = {}) {
  if (enabled !== true || fictionalOnly !== true) return null;
  if (![sameOrigin, sessionUser, resolveCurrent, ledger?.appendSpeech, ledger?.readRevision]
      .every(fn => typeof fn === "function")) throw Error("Verified staging speech dependencies required");
  const composeAnswer = createSpeechCitedAnswer(ledger, { hybrid });
  function wrap(names, operation) {
    return async (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      try {
        if (!sameOrigin(req, true)) return res.status(403).json({ code: "forbidden" });
        const user = await sessionUser(req);
        if (!id(user?.id)) return res.status(401).json({ code: "authentication_required" });
        const body = req.body;
        if (!keys(body, names) || !id(body.roomId) || !id(body.epoch)) {
          return res.status(400).json({ code: "invalid_input" });
        }
        const lookup = () => resolveCurrent({ accountId: user.id, roomId: body.roomId });
        const scope = await lookup();
        const matches = b => b?.fictional === true && id(b.tenantId) &&
          b.roomId === body.roomId && b.epoch === body.epoch &&
          Array.isArray(b.roster) && b.roster.includes(user.id);
        if (!matches(scope)) return res.status(404).json({ code: "speech_unavailable" });
        const result = await operation(body, { tenantId: scope.tenantId, accountId: user.id });
        if (result === false) return res.status(400).json({ code: "invalid_input" });
        const current = await lookup();
        if (!result || !matches(current) || current.tenantId !== scope.tenantId) {
          return res.status(404).json({ code: "speech_unavailable" });
        }
        return res.status(200).json(result);
      } catch {
        return res.status(503).json({ code: "speech_unavailable" });
      }
    };
  }
  return {
    append: wrap(["roomId", "epoch", "streamId", "ordinal", "text"], async (body, principal) => {
      const { roomId, epoch, streamId, ordinal, text } = body;
      if (!id(streamId) || !Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal > 999 ||
          typeof text !== "string" || !text.trim() || text.length > 1000) return false;
      return ledger.appendSpeech(principal, { roomId, epoch, streamId, ordinal, text });
    }),
    answer: wrap(["roomId", "epoch", "revision", "question"], async (body, principal) => {
      const { roomId, epoch, revision, question } = body;
      if (!Number.isSafeInteger(revision) || revision < 0 ||
          typeof question !== "string" || !question.trim() || question.length > 250) return false;
      const refs = { roomId, epoch, revision };
      if (!await ledger.readRevision(principal, refs)) return null;
      const result = await composeAnswer(principal, refs, question);
      return await ledger.readRevision(principal, refs) ? result : null;
    }),
    read: wrap(["roomId", "epoch", "revision"], async (body, principal) => {
      if (!Number.isSafeInteger(body.revision) || body.revision < 0) return false;
      const result = await ledger.readRevision(principal, body);
      return result && {
        revision: result.revision,
        segments: result.segments.map(({ segmentId, text }) => ({ segmentId, text })),
      };
    }),
  };
}

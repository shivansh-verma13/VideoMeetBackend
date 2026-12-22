// Hosted feature switches. A missing or invalid value means off: it is reported in the log
// (setting names only, never values) and never stops the server.
const STATES = ["off", "testers", "on"];
const ACCOUNT_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const FEATURES_OFF = Object.freeze({ recapDrafts: "off", callLinks: "off", testerIds: new Set() });

export function readFeatureSwitches(env, warn = console.warn) {
  const state = name => {
    const value = env[name];
    if (value == null || value === "") return "off";
    if (STATES.includes(value)) return value;
    warn(name + " must be off, testers or on. The feature stays off.");
    return "off";
  };
  const ids = (env.VIDEOMEET_FEATURE_TESTER_IDS || "").split(",").map(x => x.trim()).filter(Boolean);
  const valid = ids.every(id => ACCOUNT_ID.test(id));
  if (!valid) warn("VIDEOMEET_FEATURE_TESTER_IDS must be a comma-separated list of account IDs. No testers are allowed.");
  const features = {
    recapDrafts: state("VIDEOMEET_PUBLIC_RECAP_DRAFTS"),
    callLinks: state("VIDEOMEET_PUBLIC_CALL_LINKS"), // Parsed only. Call links are not available on a host yet.
    testerIds: new Set(valid ? ids : []),
  };
  if ([features.recapDrafts, features.callLinks].includes("testers") && !features.testerIds.size) {
    warn("A feature is set to testers but no tester account is listed.");
  }
  return features;
}

export const featureAllows = (features, name, accountId) =>
  features[name] === "on" || (features[name] === "testers" && features.testerIds.has(accountId));

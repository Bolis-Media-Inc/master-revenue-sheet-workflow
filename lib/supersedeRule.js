/**
 * lib/supersedeRule.js
 * Decides whether a newer pending brief should supersede an older one during
 * the brief debounce window (handlers/adHandler.js, "Supersede guard").
 *
 * A newer brief only replaces an older one when it is a re-post / correction
 * of the SAME ad: same client AND its pages cover every page of the older
 * brief. Back-to-back briefs for one client on DIFFERENT pages (e.g. an AMG
 * campaign posted once for @tonsil and once for @relewans) are separate ads
 * and must both be logged.
 *
 * Pure — no requires — so scripts/test-supersede-rule.js can run it under
 * plain `jsc` as well as node.
 */

/** Normalise parseAdMessage output (object | array | null) to an array. */
function toList(parsed) {
  if (!parsed) return [];
  return Array.isArray(parsed) ? parsed : [parsed];
}

/** Lowercase, strip "@", optionally canonicalise via a resolver (typo fixes). */
function normHandle(h, resolveHandle) {
  const raw = String(h || "").trim().toLowerCase().replace(/^@/, "");
  if (!raw) return "";
  if (typeof resolveHandle === "function") {
    try {
      const canon = resolveHandle(raw);
      if (canon) return String(canon).toLowerCase().replace(/^@/, "");
    } catch (_) { /* fall back to raw */ }
  }
  return raw;
}

function pageSet(list, resolveHandle) {
  const out = [];
  for (const item of list) {
    const h = normHandle(item && item.pageHandle, resolveHandle);
    if (h && out.indexOf(h) === -1) out.push(h);
  }
  return out;
}

/**
 * @param {object|object[]|null} olderParsed  parseAdMessage() of the older pending brief
 * @param {object|object[]|null} newerParsed  parseAdMessage() of the newer brief
 * @param {{ resolveHandle?: (h: string) => string|null }} [opts]
 * @returns {{ supersede: boolean, reason: string, olderClient: string,
 *             olderPages: string[], newerPages: string[], missingPages: string[] }}
 */
function decideSupersede(olderParsed, newerParsed, opts) {
  const resolveHandle = opts && opts.resolveHandle;
  const older = toList(olderParsed);
  const newer = toList(newerParsed);

  const olderClient = ((older[0] && older[0].client) || "").trim();
  const newerClient = ((newer[0] && newer[0].client) || "").trim();
  const olderPages  = pageSet(older, resolveHandle);
  const newerPages  = pageSet(newer, resolveHandle);
  const base = { olderClient, olderPages, newerPages, missingPages: [] };

  if (!older.length || !newer.length) {
    return Object.assign(base, { supersede: false, reason: "unparseable" });
  }
  if (!olderClient || olderClient.toLowerCase() !== newerClient.toLowerCase()) {
    return Object.assign(base, { supersede: false, reason: "different-client" });
  }

  const missingPages = olderPages.filter((h) => newerPages.indexOf(h) === -1);
  if (missingPages.length) {
    return Object.assign(base, { supersede: false, reason: "different-pages", missingPages });
  }
  // Every older page is in the newer brief (or the older brief named no
  // pages at all) → the newer one is a re-post / correction of the same ad.
  return Object.assign(base, { supersede: true, reason: "same-pages" });
}

module.exports = { decideSupersede };

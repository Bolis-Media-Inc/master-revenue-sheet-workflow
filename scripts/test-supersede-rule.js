#!/usr/bin/env node
/**
 * Tests the debounce supersede rule (lib/supersedeRule.js decideSupersede),
 * fed by the real parser.js. Pure logic — no Telegram / Sheets / Supabase.
 *
 * A newer pending brief may supersede an older one only when it is the same
 * client AND its pages cover every page of the older brief. Same client on
 * different pages = separate ads → both kept.
 *
 * Run with node (Railway shell, or anywhere Node exists):
 *
 *   node scripts/test-supersede-rule.js
 *
 * Or with macOS's built-in JavaScriptCore shell (no Node needed), from the
 * repo root:
 *
 *   /System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc scripts/test-supersede-rule.js
 *
 * Exits non-zero (node) / prints "FAILED" (jsc) if any case fails.
 */

// ── Load modules under node (require) or jsc (load + CommonJS shim) ─────────
var IS_NODE = typeof require === "function" && typeof process !== "undefined";
function loadModule(relFromRoot) {
  if (IS_NODE) return require("../" + relFromRoot);
  var module = { exports: {} };          // eslint-disable-line no-shadow
  globalThis.module = module;
  load(relFromRoot);                     // jsc: path relative to cwd (repo root)
  var out = globalThis.module.exports;
  delete globalThis.module;
  return out;
}
var log = IS_NODE ? console.log : print;

var parseAdMessage = loadModule("parser.js").parseAdMessage;
var decideSupersede = loadModule("lib/supersedeRule.js").decideSupersede;

var failures = 0;
function assert(cond, msg) {
  log((cond ? "✅ " : "❌ ") + msg);
  if (!cond) failures++;
}

function brief(client, pages) {
  var lines = [client + " - Music - $" + pages.reduce(function (s, p) { return s + p[1]; }, 0),
    "", "INSTRUCTIONS:", "- Reel", "- Permanent", "", "PAGE INFO:", "NOW / 4:45 PM AZ"];
  pages.forEach(function (p) { lines.push("@" + p[0] + " - $" + p[1]); });
  return parseAdMessage(lines.join("\n"), new Date());
}

log("\n── same-page re-post → supersede ──");
{
  var older = brief("AMG (oklou)", [["tonsil", 750]]);
  var newer = brief("AMG (oklou)", [["tonsil", 750]]);
  var v = decideSupersede(older, newer);
  assert(older && newer, "both briefs parse");
  assert(v.supersede === true, "identical re-post supersedes (reason " + v.reason + ")");
}

log("\n── correction: changed price, same page → supersede ──");
{
  var v2 = decideSupersede(brief("AMG (oklou)", [["tonsil", 700]]), brief("AMG (oklou)", [["tonsil", 750]]));
  assert(v2.supersede === true, "price correction on @tonsil supersedes");
}

log("\n── correction that ADDS a page → supersede (older pages all covered) ──");
{
  var v3 = decideSupersede(brief("Acme", [["tonsil", 500]]), brief("Acme", [["tonsil", 500], ["relewans", 350]]));
  assert(v3.supersede === true, "@tonsil ⊂ @tonsil+@relewans supersedes");
}

log("\n── different pages → both kept (11/29 AMG oklou: 81901 @tonsil vs 81910 @relewans) ──");
{
  var v4 = decideSupersede(brief("AMG (oklou)", [["tonsil", 750]]), brief("AMG (oklou)", [["relewans", 350]]));
  assert(v4.supersede === false, "@tonsil brief NOT superseded by @relewans brief");
  assert(v4.reason === "different-pages", "reason = different-pages (got " + v4.reason + ")");
  assert(v4.missingPages.join(",") === "tonsil", "missing = tonsil (got " + v4.missingPages + ")");
}
{
  var v5 = decideSupersede(brief("AMG (Slayyyter)", [["relewans", 350]]), brief("AMG (Slayyyter)", [["tonsil", 750]]));
  assert(v5.supersede === false, "11/27 Slayyyter: @relewans NOT superseded by @tonsil");
}
{
  var v6 = decideSupersede(brief("Buzz Me Up", [["dailyhumor_4u", 200]]), brief("Buzz Me Up", [["bitchyquotes", 200]]));
  assert(v6.supersede === false, "Buzz Me Up: @dailyhumor_4u NOT superseded by @bitchyquotes");
}

log("\n── partial overlap, older has an extra page → both kept ──");
{
  var v7 = decideSupersede(brief("Acme", [["tonsil", 500], ["relewans", 350]]), brief("Acme", [["tonsil", 500]]));
  assert(v7.supersede === false, "@tonsil+@relewans NOT superseded by @tonsil only");
  assert(v7.missingPages.join(",") === "relewans", "missing = relewans (got " + v7.missingPages + ")");
}

log("\n── guards ──");
{
  assert(decideSupersede(brief("Acme", [["tonsil", 500]]), brief("Other", [["tonsil", 500]])).supersede === false,
    "different client never supersedes");
  assert(decideSupersede(brief("acme", [["Tonsil", 500]]), brief("ACME", [["TONSIL", 500]])).supersede === true,
    "client + handle compare case-insensitively");
  var resolve = function (h) { return h === "tonsll" ? "tonsil" : h; };
  assert(decideSupersede(brief("Acme", [["tonsll", 500]]), brief("Acme", [["tonsil", 500]]), { resolveHandle: resolve }).supersede === true,
    "handle typo canonicalised via resolveHandle before comparing");
  assert(decideSupersede(null, brief("Acme", [["tonsil", 500]])).supersede === false, "unparseable older brief → keep");
}

log(failures ? "\nFAILED: " + failures + " case(s)" : "\nAll supersede-rule cases passed");
if (IS_NODE && failures) process.exitCode = 1;

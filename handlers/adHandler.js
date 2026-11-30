/**
 * handlers/adHandler.js
 * Called for every message in the Internal Network Ads group.
 *
 * Flow:
 *  1. Parse the message text for ad structure
 *  2. Build the row (matches columns in the revenue sheets)
 *  3. Append to Master Revenue Sheet (always)
 *  4. Append to the individual page's revenue sheet (if handle is known in pages.json)
 *  5. Forward the ad content + brief to each page's Telegram destination (if configured)
 *  6. Reply with a ✅ confirmation (or stay silent if not an ad)
 */

const { parseAdMessage }       = require("../parser");
const { insertRowByDate, currentRowNumber, markForwardedBatch, updateStatusToLive, updateAdDate, updateAdPageHandle, appendRemindersBatch, applyCenterAlignmentBatch, applyColumnCenterAlignment, sortSheetByDate, findRowsInColumn, findDuplicateRows, getHeaderRow, findOutlierDates, repinDateByClient, fixDropdownColumn, getColumnDropdownOptions, snapToDropdown, getClientDateKeys, dateKeyOf, readMasterPlacements, readPagePlacements } = require("../sheets");
const { clearBufferUpTo, getCollabBundlesByPage, getContentBundlesByPage, getFilenameBundlesByPage, getMessages, getPrecedingMessages, getStandardBundle, getBlockStructure, getBriefBlockForAI } = require("../messageBuffer");
const { parseNifMs, scheduleNifReminder } = require("../scheduler");
const { parsePostDuration }    = require("../reminders");
const pagesRegistry            = require("../lib/pages");
const adBriefs                 = require("../lib/adBriefs");
const briefAI                  = require("../lib/briefAI");

// Supports comma-separated chat IDs so a test group can run alongside production.
// e.g. TARGET_CHAT_ID=-1001111111111,-1002222222222
const TARGET_CHAT_IDS = new Set(
  (process.env.TARGET_CHAT_ID || "").split(",").map((id) => id.trim()).filter(Boolean)
);
const MASTER_SHEET_ID = process.env.MASTER_SHEET_ID;
const TAB_NAME        = process.env.SHEET_TAB_NAME      || "2026 Ad Overview";
const PAGE_TAB_NAME   = process.env.PAGE_SHEET_TAB_NAME || "IG Revenue Tracker";

// Where paused-ad / "needs /resolve" alerts go. The Monetization Team + AI
// chat (SALES_TEAM_CHAT_ID) by default; RESOLVE_ALERT_CHAT_ID overrides.
// Exported so the reminder cron (index.js) targets the same chat.
const RESOLVE_ALERT_CHAT_ID =
  (process.env.RESOLVE_ALERT_CHAT_ID || process.env.SALES_TEAM_CHAT_ID || "").trim() || null;

// Set FORWARDING_ENABLED=true in env to turn on forwarding
const FORWARDING_ENABLED = (process.env.FORWARDING_ENABLED || "").toLowerCase() === "true";

// Per-page forwarding gate now lives on the `pages` table (auto_forward column),
// driven by the Digi /admin/pages UI. The legacy ENABLED_PAGES env var was
// retired in favor of a per-row toggle — see migrations/010_pages.sql.
// A "*" env override still wins for ad-hoc all-on testing.
const ENABLED_PAGES_ALL = (process.env.ENABLED_PAGES || "").trim() === "*";
const isPageEnabled = (handle) =>
  !!handle && (ENABLED_PAGES_ALL || pagesRegistry.getAutoForward(handle));

// Placeholder values that haven't been filled in yet (to skip writing to that sheet)
const PLACEHOLDER_PATTERN = /^(SHEET_ID_|TELEGRAM_CHAT_ID_)/;

// Track recently processed ad message IDs to prevent duplicate forwarding
// (e.g. from webhook retries or Railway restarts replaying pending updates)
const _recentlyProcessed = new Set();
const DEDUP_MAX_SIZE = 200;

// Levenshtein distance — used to fuzzy-correct typo'd handles in
// "Posted on" replies against the original brief's page list. Iterative
// matrix; O(m*n) is fine for the handle lengths we deal with (<25 chars).
function _editDistance(a, b) {
  if (a === b) return 0;
  if (!a) return b.length;
  if (!b) return a.length;
  const m = a.length, n = b.length;
  const dp = new Array(n + 1);
  for (let j = 0; j <= n; j++) dp[j] = j;
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j];
      dp[j] = a[i - 1] === b[j - 1]
        ? prev
        : 1 + Math.min(prev, dp[j], dp[j - 1]);
      prev = tmp;
    }
  }
  return dp[n];
}

/**
/**
 * Parse a date written naturally inside a "Posted on" reply.
 * Accepts: "April 14th", "April 14", "Apr 14 2026", "4/14", "4-14",
 * "2026-04-14", "today", "yesterday".
 *
 * Returns a date string formatted to match the existing sheet column D
 * style ("Tue 5/5/26" — see parser.js datePosted), or null if no
 * recognizable date is present.
 *
 * Year handling: when the operator omits the year (e.g. "April 14"),
 * default to the current year UNLESS that yields a future date by
 * more than 31 days — in which case roll back to last year (catches
 * Jan-confirmation of a December post).
 */
const MONTHS = {
  jan: 0, january: 0,  feb: 1, february: 1,  mar: 2, march: 2,
  apr: 3, april: 3,    may: 4,                jun: 5, june: 5,
  jul: 6, july: 6,     aug: 7, august: 7,     sep: 8, september: 8, sept: 8,
  oct: 9, october: 9,  nov: 10, november: 10, dec: 11, december: 11,
};

function extractPostedOnDate(text) {
  if (!text) return null;

  // Walk each line. For each, both try the line as-is AND a "stripped"
  // version with "Posted on" headers, @handles, and surrounding noise
  // removed — that way single-line replies like "Posted on @goal April
  // 14" still parse, while keeping the original-line check for the
  // common date-on-its-own-line case.
  for (const rawLine of text.split("\n")) {
    const candidates = new Set();
    const trimmed = rawLine.trim();
    if (trimmed) candidates.add(trimmed);

    const stripped = trimmed
      .replace(/^(posted on|second set posted on)\b:?/i, "")
      .replace(/@[\w.]+/g, "")
      .replace(/[()–—]/g, " ")  // strip parens + em/en dashes
      .replace(/\s+/g, " ")
      .trim();
    if (stripped && stripped !== trimmed) candidates.add(stripped);

    for (const candidate of candidates) {
      const result = _parseDateToken(candidate);
      if (result) return result;
    }
  }
  return null;
}

function _parseDateToken(s) {
  const lower = s.toLowerCase();

  // "today" / "yesterday"
  if (/^today\b/.test(lower)) return formatSheetDate(new Date());
  if (/^yesterday\b/.test(lower)) {
    const d = new Date();
    d.setDate(d.getDate() - 1);
    return formatSheetDate(d);
  }

  // "April 14th 2026" / "April 14, 2026" / "April 14"
  // Allow the date to appear anywhere in the candidate string — VAs
  // sometimes prefix with extra text like "on April 14".
  const monthM = lower.match(/\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?(?:[,\s]+(\d{4}))?\b/i);
  if (monthM) {
    const month = MONTHS[monthM[1].toLowerCase()];
    const day   = parseInt(monthM[2], 10);
    const year  = monthM[3] ? parseInt(monthM[3], 10) : guessYear(month, day);
    return _formatYMD(year, month, day);
  }

  // ISO yyyy-mm-dd
  const isoM = lower.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/);
  if (isoM) {
    return _formatYMD(parseInt(isoM[1], 10), parseInt(isoM[2], 10) - 1, parseInt(isoM[3], 10));
  }

  // m/d or m/d/yy or m/d/yyyy  (also m-d-yy style). Anchor to word
  // boundaries so we don't accidentally pick up a fragment of "$400".
  const slashM = lower.match(/\b(\d{1,2})[\/\-](\d{1,2})(?:[\/\-](\d{2,4}))?\b/);
  if (slashM) {
    const month = parseInt(slashM[1], 10) - 1;
    const day   = parseInt(slashM[2], 10);
    if (month < 0 || month > 11 || day < 1 || day > 31) return null;
    let year = slashM[3] ? parseInt(slashM[3], 10) : guessYear(month, day);
    if (year < 100) year += 2000;
    return _formatYMD(year, month, day);
  }

  return null;
}

/**
 * Format a Year/Month/Day triple as "Tue 5/27/26" matching the sheet
 * convention. Pinned to noon UTC during Date construction so that
 * formatting with America/Phoenix (UTC-7) doesn't slip back a day —
 * a Railway-UTC process constructing `new Date(2026, 4, 27)` got
 * midnight UTC which is 5pm previous-day in AZ, producing "Tue 5/26/26"
 * for a user-typed "5/27" (off-by-one bug Connor saw on Lola Young).
 */
function _formatYMD(year, monthIdx, day) {
  // Date.UTC pins a timezone-independent instant; noon ensures no edge
  // condition rolls the date when re-projected to any timezone west of
  // UTC+12 or east of UTC-12 (i.e. any real-world location).
  const d = new Date(Date.UTC(year, monthIdx, day, 12, 0, 0));
  if (isNaN(d.getTime())) return null;
  return formatSheetDate(d);
}

function guessYear(month, day) {
  const today  = new Date();
  const tryNow = new Date(today.getFullYear(), month, day);
  // If it's more than 31 days in the future, the operator probably means
  // last year (e.g. logging a Dec post in January).
  if (tryNow.getTime() - today.getTime() > 31 * 24 * 3600 * 1000) {
    return today.getFullYear() - 1;
  }
  return today.getFullYear();
}

function formatSheetDate(date) {
  // Match the existing parser.js datePosted format: "Tue 5/5/26" (AZ time)
  return date.toLocaleDateString("en-US", {
    timeZone: "America/Phoenix",
    weekday: "short",
    month:   "numeric",
    day:     "numeric",
    year:    "2-digit",
  });
}

/**
 * Canonicalize a bundle's byHandle keys against the pages registry.
 * Bundle scanners (messageBuffer.js) read raw handles from Telegram text
 * / filenames. When a host line says "@dankquilius" (one-L typo) but the
 * registry has "@dankquillius", we need byHandle's key to match what the
 * canonicalized parsedList uses — otherwise the forwarder iterates over
 * parsedList handles, looks them up in byHandle, misses, and falls back
 * to "no per-page creative" warnings.
 *
 * Merges entries when canonicalization collapses two raw handles into
 * one canonical handle (e.g. both "dankquilius" and "dankquillius"
 * appear in a brief somehow → merge their media + take first non-null
 * caption).
 *
 * Returns a new bundle; safe to call with null.
 */
function canonicalizeBundleHandles(bundle) {
  if (!bundle?.byHandle || bundle.byHandle.size === 0) return bundle;
  const canon = new Map();
  for (const [handle, b] of bundle.byHandle) {
    const canonical = pagesRegistry.resolveHandle(handle) || handle;
    if (canon.has(canonical)) {
      const existing = canon.get(canonical);
      existing.media = [...existing.media, ...(b.media || [])];
      if (!existing.caption && b.caption) existing.caption = b.caption;
    } else {
      canon.set(canonical, { media: [...(b.media || [])], caption: b.caption });
    }
  }
  return { ...bundle, byHandle: canon };
}

/**
 * Drop byHandle entries whose handle isn't in the current brief's page list.
 *
 * Why this exists (Stake-after-Knicks bug, 2026-06-06): if an operator posts
 * assets (`@<handle>.jpg` covers, slides, captions) WITHOUT a matching brief
 * and then a *different* brief lands for *different* pages, the filename
 * scanner walks backwards across the orphans (no previous-brief boundary
 * stopped it) and pulls them into the new brief's `byHandle`. Phase 1
 * ambiguity detection then trips (`attributedCount < briefHandleCount` with
 * shared media present) and the brief gets paused — even though every page
 * in this brief actually has no per-page cover, just orphan content from
 * a missing brief upstream.
 *
 * Fix: after canonicalization, drop any byHandle entry whose key isn't one
 * of THIS brief's listed handles. Returns null if 0 valid entries remain so
 * the caller treats the scanner as "found nothing" and falls through to the
 * next scanner (label → standard).
 *
 * Does NOT touch `shared.media` — that pollution is a separate concern
 * (operator-hygiene: don't post brief assets without the brief). Standard
 * fallback will still pick up shared media as needed.
 *
 * Safe to call with null bundle or empty briefHandleSet (returns bundle
 * unchanged in both cases — only filters when there's something to filter
 * against).
 */
function filterBundleToBriefPages(bundle, briefHandleSet) {
  if (!bundle?.byHandle || bundle.byHandle.size === 0) return bundle;
  if (!briefHandleSet || briefHandleSet.size === 0) return bundle;
  const filtered = new Map();
  const dropped  = [];
  for (const [handle, b] of bundle.byHandle) {
    if (briefHandleSet.has(handle.toLowerCase())) {
      filtered.set(handle, b);
    } else {
      dropped.push(handle);
    }
  }
  if (dropped.length > 0) {
    console.log(
      `[adHandler] 🗑️  Dropped ${dropped.length} orphan handle(s) from bundle ` +
      `(in scanner output but not in brief's page list): ${dropped.map((h) => "@" + h).join(", ")}`
    );
  }
  if (filtered.size === 0) return null;
  return { ...bundle, byHandle: filtered };
}

/**
 * Send a stored media reference ({file_id, kind}) to a chat via the right
 * Telegram method. Used by DB-backed /replay to re-attach media when the
 * original messages are no longer in the in-memory buffer.
 *
 * Telegram file_ids stay valid as long as the bot's seen the file before,
 * regardless of how much time has passed — so this works even for briefs
 * weeks old.
 *
 * Falls back to sendDocument if kind is unknown, which works for most
 * file types as a last resort.
 *
 * @param {import("telegraf").Telegram} telegram
 * @param {string} chatId
 * @param {{file_id: string, kind: string}} ref
 */
async function sendByKind(telegram, chatId, ref) {
  if (!ref || !ref.file_id) return;
  switch (ref.kind) {
    case "photo":     return telegram.sendPhoto    (chatId, ref.file_id);
    case "video":     return telegram.sendVideo    (chatId, ref.file_id);
    case "document":  return telegram.sendDocument (chatId, ref.file_id);
    case "animation": return telegram.sendAnimation(chatId, ref.file_id);
    case "audio":     return telegram.sendAudio    (chatId, ref.file_id);
    case "voice":     return telegram.sendVoice    (chatId, ref.file_id);
    case "video_note": return telegram.sendVideoNote(chatId, ref.file_id);
    default:          return telegram.sendDocument(chatId, ref.file_id); // best-effort fallback
  }
}

/**
 * Pull the highest-resolution file_id + media kind out of a Telegram message.
 * The kind tells a future /replay which Telegram API to use to re-send the
 * file (sendPhoto vs sendVideo vs sendDocument vs sendAnimation etc.) —
 * file_id alone doesn't reveal type, so we record both.
 *
 * Returns null if the message carries no media (e.g. text-only).
 *
 * @returns {{file_id: string, kind: string} | null}
 */
function extractMediaRef(msg) {
  if (!msg) return null;
  if (msg.photo && msg.photo.length > 0) {
    // photo is an array of size variants — last is highest resolution
    return { file_id: msg.photo[msg.photo.length - 1].file_id, kind: "photo" };
  }
  if (msg.video)      return { file_id: msg.video.file_id,      kind: "video" };
  if (msg.document)   return { file_id: msg.document.file_id,   kind: "document" };
  if (msg.animation)  return { file_id: msg.animation.file_id,  kind: "animation" };
  if (msg.audio)      return { file_id: msg.audio.file_id,      kind: "audio" };
  if (msg.voice)      return { file_id: msg.voice.file_id,      kind: "voice" };
  if (msg.video_note) return { file_id: msg.video_note.file_id, kind: "video_note" };
  return null;
}

/**
 * Like extractMediaRef but ALWAYS carries the source message_id (and filename
 * when present), even for media with no bot file_id — e.g. messages re-injected
 * from chat history by /catchup, where only the message_id is bot-usable.
 * Downstream (postAssignmentUI / runGroupCoverForward) sends by file_id when
 * present, else copyMessage/forwardMessage by msg_id, so a ref with msg_id and
 * no file_id still forwards. Returns null only for non-media messages.
 */
// A caption that's nothing but @handle(s) is a page-attribution line that
// leaked into the caption slot (e.g. "@moist"), not real IG copy — never send
// it as a caption.
function isBareHandleCaption(t) {
  return !!t && /^(@[\w.]+[\s,]*)+$/.test(String(t).trim());
}

function mediaRefWithId(msg) {
  if (!msg) return null;
  const ref = extractMediaRef(msg);
  const file_name = msg.document?.file_name || msg.video?.file_name || msg.audio?.file_name || null;
  if (ref) return { ...ref, msg_id: msg.message_id, file_name };
  if (msg.message_id == null) return null;
  // No bot file_id (history re-inject) — infer kind from the media marker.
  const kind = msg.video ? "video" : msg.animation ? "animation" : msg.audio ? "audio"
             : msg.document ? "document" : msg.photo ? "photo" : null;
  if (!kind) return null;
  return { file_id: null, kind, msg_id: msg.message_id, file_name };
}

/**
 * Delete the bot's PRIOR forwarded messages for a campaign in one page's
 * chat, so a /replay can do a clean delete + resend instead of stacking a
 * second copy on top of the first (the Stake Day 19 cleanup ask).
 *
 * "Campaign" = all ad_briefs rows with the same client name in the same
 * source chat. This matters for the delete+resend workflow: the correct
 * media lives on brief copy A, but the junk was forwarded by copy B — both
 * are rows for the same campaign, so we sweep all of them.
 *
 * Deletes every id in each page row's forwarded_message_ids. For LEGACY
 * rows that stored only the brief id (length === 1, caption not captured),
 * also deletes id-1 — the bot always sends the caption immediately before
 * the brief, so id-1 is that caption.
 *
 * Best-effort: deleteMessage failures (>48h window, already gone, not ours)
 * are swallowed. Returns the count actually deleted.
 */
async function deletePriorCampaignForwards(telegram, sourceChatId, clientName, handle, destChatId) {
  const sb = adBriefs._supabase;
  if (!sb || !clientName) return 0;
  try {
    const { data: briefs } = await sb
      .from("ad_briefs")
      .select("id")
      .eq("telegram_chat_id", Number(sourceChatId))
      .ilike("client", clientName);
    if (!briefs || briefs.length === 0) return 0;

    const { data: pages } = await sb
      .from("ad_brief_pages")
      .select("forwarded_message_ids")
      .in("brief_id", briefs.map((b) => b.id))
      .eq("page_handle", handle.toLowerCase());
    if (!pages || pages.length === 0) return 0;

    const toDelete = new Set();
    for (const p of pages) {
      const ids = (p.forwarded_message_ids || []).map(Number).filter(Number.isFinite);
      for (const id of ids) toDelete.add(id);
      if (ids.length === 1) toDelete.add(ids[0] - 1); // legacy: caption sits at briefId-1
    }

    let deleted = 0;
    for (const id of toDelete) {
      try { await telegram.deleteMessage(destChatId, id); deleted++; }
      catch (_) { /* >48h / already gone / not ours — ignore */ }
    }
    if (deleted > 0) {
      console.log(`[adHandler] 🧹 /replay cleaned ${deleted} prior msg(s) in ${destChatId} for @${handle}`);
    }
    return deleted;
  } catch (err) {
    console.error(`[adHandler] deletePriorCampaignForwards (non-fatal): ${err.message}`);
    return 0;
  }
}

/**
 * Build a row for an individual page's "IG Revenue Tracker" tab.
 * Column structure (different from master sheet):
 *
 *  A: Client Name  — parsed client
 *  B: Ad Type      — parsed category
 *  C: Bulk #       — e.g. "11/15"
 *  D: Date Posted  — e.g. "Mon 3/9/26"
 *  E: Post Type    — Reels / Carousel / Story / Feed (from INSTRUCTIONS)
 *  F: Post Duration — Permanent / 24hr / 1hr NIF etc. (from INSTRUCTIONS)
 *  G: Ad Price     — "$500"
 *  H: Notes        — (blank — filled manually)
 */
function buildPageRow(parsed) {
  return [
    parsed.client        || "",  // A: Client Name
    parsed.category      || "",  // B: Ad Type
    parsed.bulkNum       || "",  // C: Bulk #
    parsed.datePosted    || "",  // D: Date Posted
    parsed.postType      || "",  // E: Post Type (Reels, Carousel, Story, Feed)
    parsed.postDuration  || "",  // F: Post Duration (Permanent, 24hr, 30 Days, etc.)
    parsed.adPrice != null ? `$${parsed.adPrice}` : "", // G: Ad Price
    "",                          // H: Notes
  ];
}

/**
 * Like buildPageRow, but first snaps the dropdown fields (B Ad Type,
 * E Post Type, F Post Duration) to the DESTINATION sheet's ACTUAL dropdown
 * options. Each page has its own dropdowns, so this matches whatever that page
 * expects (e.g. the bot's "30 Days" → that sheet's "30 days") — no red
 * "invalid" flags on new rows. Fail-open: if the validation can't be read, the
 * original values are written (never blocks a forward). Reads are cached per
 * (sheet, column), so this is a one-time cost per sheet.
 */
async function buildPageRowSnapped(sheetId, parsed) {
  try {
    const [adType, postType, postDur] = await Promise.all([
      getColumnDropdownOptions(sheetId, PAGE_TAB_NAME, "B"),
      getColumnDropdownOptions(sheetId, PAGE_TAB_NAME, "E"),
      getColumnDropdownOptions(sheetId, PAGE_TAB_NAME, "F"),
    ]);
    const snapped = {
      ...parsed,
      category:     adType   ? snapToDropdown(parsed.category, adType)      : parsed.category,
      postType:     postType ? snapToDropdown(parsed.postType, postType)    : parsed.postType,
      postDuration: postDur  ? snapToDropdown(parsed.postDuration, postDur) : parsed.postDuration,
    };
    return buildPageRow(snapped);
  } catch (err) {
    console.error(`[adHandler] buildPageRowSnapped (writing raw): ${err.message}`);
    return buildPageRow(parsed);
  }
}

/**
 * Build the row array matching the Master Revenue Sheet "2026 Ad Overview" tab:
 *
 *  A: Forwarded   — left blank (checkbox, VA ticks manually)
 *  B: Client Name — parsed client
 *  C: Ad Type     — parsed category
 *  D: Date        — message date  e.g. "Thu 3/5/26"
 *  E: Time (MST)  — time from PAGE INFO  e.g. "4:45 PM"
 *  F: Page        — @pageHandle
 *  G: Bulk #      — left blank (manual)
 *  H: Page Ad Price — "$750"
 *  I: Status      — left blank (manual)
 *  J: Views       — left blank (filled in later)
 *  K: NIF         — NIF/duration from INSTRUCTIONS  e.g. "30min NIF"
 */
function buildRow(parsed) {
  return [
    "",                                               // A: Forwarded (checkbox — skip)
    parsed.client,                                    // B: Client Name
    parsed.category,                                  // C: Ad Type
    parsed.datePosted,                                // D: Date
    parsed.timeMST || "",                             // E: Time (MST)
    parsed.pageHandle ? `@${parsed.pageHandle}` : "", // F: Page
    parsed.bulkNum || "",                             // G: Bulk # (e.g. "11/15")
    parsed.adPrice != null ? `$${parsed.adPrice}` : "", // H: Page Ad Price ($0 is valid)
    parsed.status || "Scheduled",                     // I: Status — override via parsed.status (e.g. "Live" on /syncsheets recovery)
    "",                                               // J: Views (filled manually later)
    parsed.nif || "",                                 // K: NIF
  ];
}

/**
 * Build a per-page version of the brief — strips other pages from the
 * PAGE INFO list and rewrites the header dollar amount to just this
 * page's price. Matches the convention VAs follow when copy-pasting:
 *
 *   Phil Heave JerkMate - Sexual - $4,350         →   Phil Heave JerkMate - Sexual - $600
 *
 *   PAGE INFO:                                         PAGE INFO:
 *   11:30am AZ / 2:30pm EST                            11:30am AZ / 2:30pm EST
 *   @moist - $750                                      @thefuck.tv - $600
 *   @dailyhumor_4u - $700
 *   @i_have_no_memes96_v2 - $600
 *   @thefuck.tv - $600
 *   …
 *
 * Strategy: extract the original line for this handle verbatim (so any
 * bulk numbers, parentheticals, or other annotations Danielson adds
 * survive intact), and keep the INSTRUCTIONS section unchanged.
 *
 * Returns null when the brief can't be parsed cleanly (no PAGE INFO
 * section, no matching handle line) so the caller can fall back to
 * forwardMessage of the original.
 */
function buildPerPageBriefText(originalText, pageHandle, pagePriceFromParser) {
  if (!originalText) return null;
  const pageInfoIdx = originalText.search(/PAGE INFO:/i);
  if (pageInfoIdx === -1) return null;

  let   headerPart = originalText.slice(0, pageInfoIdx);
  const infoPart   = originalText.slice(pageInfoIdx);

  // Strip OTHER pages' per-page tracking links from the header/INSTRUCTIONS
  // block. Affiliate briefs (FashionNova) list a unique UTM link per page up
  // here, e.g. "@thefuck.tv - https://…utm_campaign=thefuck.tv" — one line
  // per page. Without stripping, every page's brief copy carried all 4 pages'
  // links. Keep ONLY this page's link line; leave all non-link lines (brand
  // mentions like "Tag @FashionNova", bullets, etc.) untouched.
  headerPart = headerPart
    .split("\n")
    .filter((ln) => {
      const m = ln.match(/^\s*@([\w.]+)\s*-\s*https?:\/\//i);
      if (!m) return true;                                       // not a per-page link
      return m[1].toLowerCase() === pageHandle.toLowerCase();    // keep only this page's
    })
    .join("\n");

  // Find the original line for THIS handle inside PAGE INFO (verbatim).
  // Escape dots for regex (handles like "thefuck.tv", "secrets.jp").
  const handleEsc = pageHandle.replace(/[.\\]/g, "\\$&");
  const pageLineRe = new RegExp(`^[ \\t]*\\(?[^@\\n]*@${handleEsc}\\b.*$`, "mi");
  const pageLineMatch = infoPart.match(pageLineRe);
  if (!pageLineMatch) return null; // handle not present in PAGE INFO list
  const pageLine = pageLineMatch[0].trim();

  // Extract the time / date header line (first non-empty, non-@ line after
  // "PAGE INFO:"). Preserves whatever format Danielson used.
  const infoLines = infoPart.split("\n");
  let timeLine = "";
  for (let i = 1; i < infoLines.length; i++) {
    const t = infoLines[i].trim();
    if (!t) continue;
    if (t.startsWith("@") || /^\(/.test(t)) break; // hit the page list
    timeLine = t;
    break;
  }

  // Rewrite header price to this page's. Matches "$<number>" at end of
  // the FIRST line (the header). Leaves rest of headerPart (INSTRUCTIONS,
  // senior tags, bullets) untouched.
  //
  // Use function replacer (not string with $N backrefs) because the
  // pricePart contains "$<number>" and "$100" / "$200" etc. would otherwise
  // be parsed as group-N backreferences by String.replace.
  const pricePart = pagePriceFromParser != null ? `$${pagePriceFromParser}` : "$0";
  const newHeader = headerPart.replace(
    /^([^\n]+?)\s*-\s*\$[\d,]+(?:\.\d+)?(\s*\n)/,
    (_match, g1, g2) => `${g1} - ${pricePart}${g2}`,
  );

  // Reassemble. Preserve any whitespace style by re-using a typical layout.
  const trimmedHeader = newHeader.trimEnd();
  return `${trimmedHeader}\n\nPAGE INFO:\n\n${timeLine ? timeLine + "\n\n" : ""}${pageLine}`;
}

/**
 * Send a per-page version of the ad brief to a page's Telegram destination.
 *
 * Previously this was a `forwardMessage` that re-sent the full brief (every
 * page + every price). Now we rebuild a brief that contains only THIS page's
 * row + THIS page's price in the header — matches how VAs manually format
 * briefs in IG Ads chats. If the rewrite fails (parser couldn't isolate the
 * handle), falls back to forwardMessage of the original brief so the chat
 * still gets something.
 *
 * Content (media/video) is forwarded separately upstream — bm_tracking_bot
 * only handles the brief text here.
 *
 * @param {object} telegram        ctx.telegram (Telegraf Telegram instance)
 * @param {string} sourceChatId    The group the ad came from
 * @param {number} adMessageId     The ad brief's message_id (for fallback forward)
 * @param {string} originalText    The original brief's text (for rewriting)
 * @param {string} destChatId      Destination Telegram chat ID (page's group/DM)
 * @param {string} pageHandle      Page handle (e.g. "thefuck.tv")
 * @param {object} parsedItem      Parsed item for this page (gives adPrice, etc.)
 */
async function forwardToPage(telegram, sourceChatId, adMessageId, originalText, destChatId, pageHandle, parsedItem) {
  const perPageText = buildPerPageBriefText(originalText, pageHandle, parsedItem?.adPrice);
  if (perPageText) {
    try {
      const sent = await telegram.sendMessage(destChatId, perPageText);
      console.log(`[adHandler] ✅ Per-page brief @${pageHandle} → ${destChatId} ($${parsedItem?.adPrice ?? "?"})`);
      return sent?.message_id ?? null;
    } catch (err) {
      console.error(`[adHandler] ❌ Per-page brief @${pageHandle} → ${destChatId}: ${err.message} — falling back to original forward`);
    }
  } else {
    console.warn(`[adHandler] ⚠️ Couldn't build per-page brief for @${pageHandle} — using original forward`);
  }

  // Fallback: forward the original brief verbatim
  try {
    const sent = await telegram.forwardMessage(destChatId, sourceChatId, adMessageId);
    console.log(`[adHandler] ✅ Forward brief @${pageHandle} → ${destChatId} (full brief, rewrite skipped)`);
    return sent?.message_id ?? null;
  } catch (err) {
    console.error(`[adHandler] ❌ Forward brief @${pageHandle} → ${destChatId}: ${err.message}`);
  }
  return null;
}

/**
 * Main handler — called by the Telegraf bot for every incoming message.
 */
/**
 * /replay — re-run brief forwarding for a previously-processed brief.
 *
 * Triggered when an admin replies to a brief with "/replay" (optionally
 * followed by specific @handles). Useful when forwarding failed for one
 * or more pages (e.g., bot wasn't a member of the destination chat at
 * the time of the original processing) and is now fixed.
 *
 * Skips master sheet write, per-page sheet write, mark-forwarded, and
 * NIF reminder scheduling — those side effects were already done by the
 * original processing run. Replay is PURE Telegram re-forwarding.
 *
 * Constraint: the brief + its preceding media must still be in the
 * messageBuffer (capped at MAX_BUFFER_PER_CHAT = 30 messages per chat).
 * If the buffer has aged out, surface a clear error.
 */
async function handleReplayCommand(ctx) {
  // Admin gate — /replay re-triggers forwards, so restrict to the bot's
  // configured admin. WIZARD_ADMIN_USER_ID is the numeric Telegram user
  // ID set in env (5849045894 = Connor on master-revenue-sheet-workflow).
  const adminId = parseInt(process.env.WIZARD_ADMIN_USER_ID || "0", 10);
  if (adminId && ctx.from?.id !== adminId) {
    console.log(`[adHandler] /replay denied — user ${ctx.from?.id} is not admin (${adminId})`);
    return;
  }

  const cmdText = (ctx.message?.text || "").trim();
  const handleMatches = cmdText.match(/@([\w.]+)/g) || [];
  const requestedHandles = handleMatches.map((h) => h.slice(1).toLowerCase());

  // Two paths to find the brief:
  //   1. Reply mode — reply to the brief, use reply_to_message
  //   2. Search mode — campaign name follows /replay (before any @handles)
  let briefText, briefMessageId, sourceChatId, briefDate;
  // Sender of the original brief — needed for self-heal insertBrief() when
  // the brief was silently dropped by an old parser bug and we need to
  // create the ad_briefs row from scratch during /replay.
  let briefSenderUserId = null;
  let briefSenderHandle = null;
  const replyTo = ctx.message?.reply_to_message;

  if (replyTo) {
    // Reply mode — first try the replied message itself
    briefText         = replyTo.text || replyTo.caption || "";
    briefMessageId    = replyTo.message_id;
    sourceChatId      = String(ctx.chat.id);
    briefDate         = new Date((replyTo.date || Math.floor(Date.now() / 1000)) * 1000);
    briefSenderUserId = replyTo.from?.id ?? null;
    briefSenderHandle = replyTo.from?.username ?? null;
    if (!briefText) {
      // DB fallback — replied msg has no text but we may have captured it earlier.
      // Happens when the brief is a media-only message and the captured raw_text
      // is on a different originating message_id.
      const dbBrief = await adBriefs.findBriefByTelegramMessage(
        Number(ctx.chat.id),
        replyTo.message_id,
      );
      if (dbBrief) {
        briefText = dbBrief.raw_text;
        briefDate = new Date(dbBrief.received_at);
        console.log(`[adHandler] 🔁 /replay reply-mode found brief in DB — brief_id=${dbBrief.id.slice(0, 8)}…`);
      } else {
        await ctx.reply("❌ Replied message has no text — can't replay.").catch(() => {});
        return;
      }
    }
  } else if (/^\/replay\s+(?:\d{4,}|(?:https?:\/\/)?t\.me\/\S+)\s*$/i.test(cmdText)) {
    // Message-id mode — "/replay 67165" OR "/replay <pasted message link>".
    // The team has no easy way to read a raw message id, so accept the link
    // Telegram gives them directly (tap message → Copy Link →
    // https://t.me/c/1868750472/67165) and pull the id out ourselves — it's the
    // LAST number in the link (c/<chatId>/<msgId>, or .../<topic>/<msgId>).
    // Resolves the brief from the DB by Telegram message id, so /replay can run
    // from ANY chat (e.g. Monetization) without replying to the source message.
    const arg = cmdText.replace(/^\/replay\s*/i, "").trim();
    const link = arg.match(/t\.me\/\S+/i);
    let mid;
    if (link) {
      const nums = link[0].match(/\d+/g) || [];
      mid = nums.length ? Number(nums[nums.length - 1]) : NaN;
    } else {
      mid = Number(arg);
    }
    if (!Number.isFinite(mid) || mid <= 0) {
      await ctx.reply("❌ Couldn't read a message id. Paste the message link (tap the message → Copy Link) or the number, e.g. /replay 67165").catch(() => {});
      return;
    }
    let b = null;
    if (adBriefs._supabase) {
      const { data } = await adBriefs._supabase
        .from("ad_briefs")
        .select("id, client, raw_text, received_at, telegram_chat_id, telegram_message_id, shared_media, shared_caption")
        .eq("telegram_message_id", mid)
        .order("received_at", { ascending: false })
        .limit(1);
      b = data?.[0] || null;
    }
    if (!b) {
      // Never-ingested brief — no DB row to replay from (dropped Telegram
      // update; the bot never saw the message). Recover it straight from chat
      // history the same way /catchup's Forward button does: re-read + re-inject
      // the block, then run the normal forward pipeline. Works for ANY age
      // (unlike /catchup's 72h window). No dup risk — we just confirmed there's
      // no existing record.
      const DEFAULT_SOURCE = ((process.env.TARGET_CHAT_ID || "").split(",")[0].trim()) || "-1001868750472";
      let recoverChat = DEFAULT_SOURCE;
      if (link) { const c = link[0].match(/c\/(\d+)\//i); if (c) recoverChat = "-100" + c[1]; }
      await ctx.reply(`🔎 Not in the books — recovering brief ${mid} from chat history…`).catch(() => {});
      let briefMsg;
      try {
        const { reinjectBriefWindow } = require("./catchupHandler");
        briefMsg = await reinjectBriefWindow(Number(recoverChat), mid);
      } catch (err) {
        await ctx.reply(`❌ Couldn't re-read history: ${err.message}`).catch(() => {});
        return;
      }
      if (!briefMsg) {
        await ctx.reply(`❌ Message ${mid} not found in chat history (deleted?).`).catch(() => {});
        return;
      }
      const replyChatId = ctx.chat?.id || Number(recoverChat);
      const fakeCtx = {
        message:               briefMsg,
        chat:                  { id: Number(recoverChat) },
        from:                  briefMsg.from,
        telegram:              ctx.telegram,
        _isDeferredProcessing: true,
        _resolvePromptChatId:  replyChatId,
        reply: (t, e) => ctx.telegram.sendMessage(replyChatId, t, e),
      };
      try {
        await handleAdMessage(fakeCtx);
        await ctx.reply(`✅ Recovered + forwarded brief ${mid} (was a missed / never-ingested update).`).catch(() => {});
      } catch (err) {
        console.error(`[adHandler] /replay recover failed ${recoverChat}/${mid}: ${err.message}`);
        await ctx.reply(`❌ Recovery forward failed: ${err.message}`).catch(() => {});
      }
      return;
    }
    briefText      = b.raw_text;
    briefMessageId = mid;
    sourceChatId   = String(b.telegram_chat_id);
    briefDate      = new Date(b.received_at);
    console.log(`[adHandler] 🔁 /replay msg-id mode — brief ${b.id.slice(0, 8)}… (msg ${mid}, chat ${sourceChatId})`);
  } else {
    // Search mode — strip "/replay" + handle mentions to get the campaign name
    const campaignName = cmdText
      .replace(/^\/replay\s*/i, "")
      .replace(/@[\w.]+/g, "")
      .trim();
    if (!campaignName) {
      await ctx.reply(
        "❌ Usage:\n" +
        "• Reply to a brief with `/replay [@handle …]`\n" +
        "• Or type `/replay <campaign name> @handle [@handle …]`\n\n" +
        "Example: `/replay stake bet slip day 5 @howeverythingworks`",
        { parse_mode: "Markdown" }
      ).catch(() => {});
      return;
    }
    // No @-handle filter = forward to ALL pages in the matched brief.
    // This is the common case ("re-process this whole brief, I'm not
    // cherry-picking pages"). Previously the command required at least
    // one @-handle, which is overkill for the common case and surprising
    // when the campaign name happens to contain an @-mention (e.g.
    // "/replay Justin @FruitSnacks California Candidates" — the
    // @FruitSnacks would be parsed as a target page filter and bail).
    // Empty requestedHandles flows through to the forward loop below,
    // where uniqueHandles defaults to all pages in the brief.

    // Search each TARGET chat's buffer for a brief matching this campaign name.
    // Match = every word in the query appears in the brief's client field
    // (case-insensitive). Walks newest → oldest so we hit the most recent
    // matching brief if multiple exist.
    const queryWords = campaignName.toLowerCase().split(/\s+/).filter(Boolean);
    let match = null;
    outer: for (const tc of TARGET_CHAT_IDS) {
      const msgs = getMessages(tc);
      for (let i = msgs.length - 1; i >= 0; i--) {
        const msg = msgs[i];
        const t = msg.text || msg.caption || "";
        if (!t) continue;
        const parsed = parseAdMessage(t, new Date((msg.date || 0) * 1000));
        if (!parsed) continue;
        const items = Array.isArray(parsed) ? parsed : [parsed];
        const briefClient = (items[0]?.client || "").toLowerCase();
        if (!briefClient) continue;
        if (queryWords.every((w) => briefClient.includes(w))) {
          match = { msg, chatId: tc, items, parsedClient: items[0]?.client };
          break outer;
        }
      }
    }

    // ── DB fallback ─────────────────────────────────────────────────────────
    // Buffer miss → check the ad_briefs table (persisted since 8fc4cda).
    // This lets /replay reach briefs older than the in-memory buffer's window.
    // Limitation: DB has raw_text + shared media file_ids but no Message
    // objects, so media re-attachment via DB requires schema extension to
    // store media types (out of scope this commit). For now the DB path
    // forwards the per-page brief text only — same UX as a text-only
    // campaign like Stake. Full media replay from DB lands in a follow-up.
    let dbBrief = null;
    if (!match) {
      const candidates = await adBriefs.findBriefsByClient(campaignName, 5);
      if (candidates.length > 0) {
        // Default: most recent match (already sorted DESC). If multiple,
        // surface the date list so user can re-issue with a more specific name.
        dbBrief = candidates[0];
        if (candidates.length > 1) {
          // Heads-up listing: monthly-recurring briefs (Stake bet slip etc.)
          // will have multiple matches. Show date_posted so user can confirm.
          const lines = candidates.map((b, i) => {
            const dt = new Date(b.received_at).toLocaleString("en-US", {
              timeZone: "America/Phoenix",
              weekday: "short",
              month:   "numeric",
              day:     "numeric",
              year:    "2-digit",
              hour:    "numeric",
              minute:  "2-digit",
            });
            return `${i === 0 ? "▶" : " "} [${i + 1}] ${dt} — ${b.client}`;
          });
          await ctx.reply(
            `🔍 Found ${candidates.length} briefs matching "${campaignName}".\n` +
            `Replaying the most recent (▶):\n\n${lines.join("\n")}\n\n` +
            `If you wanted a different one, re-run /replay with a more specific name ` +
            `(e.g. add the month: "${campaignName} ${new Date(candidates[0].received_at).toLocaleString("en-US", { month: "short", timeZone: "America/Phoenix" })}").`,
            { parse_mode: "Markdown" }
          ).catch(() => {});
        }
      }
    }

    if (!match && !dbBrief) {
      await ctx.reply(
        `❌ Couldn't find a brief matching "${campaignName}" in the bot's recent buffers ` +
        `or DB history.\n\n` +
        `Either the brief was never seen by this bot (predates DB capture, deployed today) ` +
        `or the name doesn't match. Try replying to the brief directly with ` +
        `\`/replay @${requestedHandles.join(" @")}\` instead.`,
        { parse_mode: "Markdown" }
      ).catch(() => {});
      return;
    }

    if (match) {
      briefText         = match.msg.text || match.msg.caption || "";
      briefMessageId    = match.msg.message_id;
      sourceChatId      = match.chatId;
      briefDate         = new Date((match.msg.date || 0) * 1000);
      briefSenderUserId = match.msg.from?.id ?? null;
      briefSenderHandle = match.msg.from?.username ?? null;
      console.log(`[adHandler] 🔁 /replay search (buffer) found "${match.parsedClient}" in chat ${sourceChatId} (msg ${briefMessageId})`);
    } else {
      // DB path — brief already exists in ad_briefs, no self-heal needed
      briefText         = dbBrief.raw_text;
      briefMessageId    = dbBrief.telegram_message_id;
      sourceChatId      = String(dbBrief.telegram_chat_id);
      briefDate         = new Date(dbBrief.received_at);
      briefSenderUserId = dbBrief.sender_user_id ?? null;
      briefSenderHandle = dbBrief.sender_handle ?? null;
      console.log(`[adHandler] 🔁 /replay search (DB) found "${dbBrief.client}" — brief_id=${dbBrief.id.slice(0, 8)}…`);
    }
  }

  // Re-parse the brief (search mode parsed once already, but re-parse for
  // consistency — cheap and ensures parsedList is always available below)
  const parsed = parseAdMessage(briefText, briefDate);
  if (!parsed) {
    await ctx.reply("❌ Couldn't parse the brief.").catch(() => {});
    return;
  }
  const parsedList = Array.isArray(parsed) ? parsed : [parsed];

  // Canonicalize brief-listed handles via the registry — same fuzzy-resolution
  // applied during initial brief processing. This way the brief's "dankquilius"
  // (one-L typo) gets matched to the registered "dankquillius", and the user
  // can pass either spelling in their /replay command.
  for (const item of parsedList) {
    if (!item.pageHandle) continue;
    const canonical = pagesRegistry.resolveHandle(item.pageHandle);
    if (canonical && canonical !== item.pageHandle.toLowerCase()) {
      item.pageHandle = canonical;
    }
  }
  // Also canonicalize user-requested handles so /replay accepts either
  // spelling when the registry has a canonical form for it.
  const canonicalRequested = requestedHandles.map((h) => pagesRegistry.resolveHandle(h) || h);

  // Figure out which handles to target
  const briefHandles = new Set(parsedList.map((p) => p.pageHandle?.toLowerCase()).filter(Boolean));
  let targetHandles;
  if (canonicalRequested.length === 0) {
    targetHandles = [...briefHandles];
  } else {
    const valid   = canonicalRequested.filter((h) => briefHandles.has(h));
    const invalid = canonicalRequested.filter((h) => !briefHandles.has(h));
    if (valid.length === 0) {
      await ctx.reply(
        `❌ None of those handles are in this brief.\n\n` +
        `Brief lists: ${[...briefHandles].map((h) => "@" + h).join(", ") || "(none)"}`
      ).catch(() => {});
      return;
    }
    targetHandles = valid;
    if (invalid.length > 0) {
      console.warn(`[adHandler] /replay: ignoring handles not in brief: ${invalid.join(", ")}`);
    }
  }

  // Filter to pages that are auto_forward + have a chat_id
  const ready  = targetHandles.filter((h) => isPageEnabled(h) && pagesRegistry.getChatId(h));
  const noFwd  = targetHandles.filter((h) => !isPageEnabled(h));
  const noChat = targetHandles.filter((h) => isPageEnabled(h) && !pagesRegistry.getChatId(h));
  if (ready.length === 0) {
    let msg = "❌ No targetable handles.\n\n";
    if (noFwd.length > 0)  msg += `auto_forward=false: ${noFwd.map((h) => "@" + h).join(", ")}\n`;
    if (noChat.length > 0) msg += `No chat_id configured: ${noChat.map((h) => "@" + h).join(", ")}\n`;
    await ctx.reply(msg.trim()).catch(() => {});
    return;
  }

  // ── Look up brief + page rows in DB ─────────────────────────────────────
  // If this brief was processed AFTER the adBriefs wiring landed (8fc4cda),
  // we can backfill any sheet rows that were missed at original-processing
  // time (e.g. dropped by Sheets API quota errors). When briefRowId is null
  // — either DB disabled or brief predates the capture — skip backfill
  // silently and just do pure Telegram re-forwarding.
  let dbBriefForBackfill = await adBriefs.findBriefByTelegramMessage(
    Number(sourceChatId),
    briefMessageId,
  );
  const dbPagesByHandle = new Map();

  // ── Self-heal: brief in buffer but never written to DB ─────────────────
  // Triggered when a brief came through bm_tracking_bot but was silently
  // dropped — most commonly because the parser failed (old CPM header bug,
  // future similar edge cases). The brief is in message_buffer (so we
  // found it via /replay's buffer search) but never made it into
  // ad_briefs. Without this block, /resolve has no DB row to target and
  // the brief's audit trail is lost forever.
  //
  // What we do here: insert the brief row + page rows from the parsed
  // data we already have in hand. We deliberately DON'T write to Master
  // sheet or per-page sheets — those are handled by the existing
  // /syncsheets command after self-heal, which keeps this block focused
  // and avoids duplicating the sheet-writing pipeline.
  if (!dbBriefForBackfill && parsedList.length > 0 && adBriefs._supabase) {
    try {
      const first = parsedList[0];
      const totalPrice = parsedList.reduce(
        (s, p) => s + (Number.isFinite(p.adPrice) ? p.adPrice : 0),
        0,
      );
      const newBriefId = await adBriefs.insertBrief({
        telegramChatId:    Number(sourceChatId),
        telegramMessageId: briefMessageId,
        senderUserId:      briefSenderUserId,
        senderHandle:      briefSenderHandle,
        rawText:           briefText,
        client:            first.client ?? null,
        category:          first.category ?? null,
        totalPrice,
        postType:          first.postType ?? null,
        postDuration:      first.postDuration ?? null,
        nif:               first.nif ?? null,
        datePosted:        first.datePosted ?? null,
        timeMst:           first.timeMST ?? null,
      });
      if (newBriefId) {
        const pageRows = parsedList
          .filter((p) => p.pageHandle)
          .map((p) => ({
            pageHandle: p.pageHandle.toLowerCase(),
            bulkNum:    p.bulkNum || null,
            pagePrice:  Number.isFinite(p.adPrice) ? p.adPrice : null,
          }));
        await adBriefs.insertBriefPages(newBriefId, pageRows);
        console.log(`[adHandler] 🩹 /replay self-heal: created brief ${newBriefId.slice(0, 8)}… + ${pageRows.length} page rows (was missing from DB)`);
        await ctx.reply(
          `🩹 *Self-healed:* this brief had no DB record (likely silently dropped by an older parser bug). ` +
          `Created \`#${newBriefId.slice(0, 8)}\` with ${pageRows.length} page row(s). ` +
          `Now you can run \`/resolve ${newBriefId.slice(0, 8)}\` to assign covers, ` +
          `or \`/syncsheets\` to backfill the sheet rows.`,
          { parse_mode: "Markdown" }
        ).catch(() => {});
        // Re-fetch so the downstream backfill logic sees the new row
        dbBriefForBackfill = await adBriefs.findBriefByTelegramMessage(
          Number(sourceChatId),
          briefMessageId,
        );
      }
    } catch (err) {
      console.error(`[adHandler] /replay self-heal failed: ${err.message}`);
    }
  }

  // ── Prefer the richest campaign copy for MEDIA ─────────────────────────
  // Delete+resend can leave the real creative on an EARLIER brief copy while
  // a later, media-less copy is the one still in the chat (Stake Day 19:
  // copy A had 9 covers + 7 slides, copy C had none). If the resolved copy
  // has no media in DB but a sibling copy of the same campaign (same client
  // + chat) does, switch the media/page source to that sibling so /replay
  // re-sends real content instead of an empty brief. Purely additive — only
  // fires when the resolved copy is empty, so it can't degrade a good replay.
  if (dbBriefForBackfill && adBriefs._supabase && dbBriefForBackfill.client) {
    try {
      let ownMedia = (dbBriefForBackfill.shared_media || []).length;
      const ownPages = await adBriefs.getBriefPages(dbBriefForBackfill.id);
      ownMedia += ownPages.reduce((s, p) => s + (p.page_media?.length || 0), 0);
      if (ownMedia === 0) {
        const { data: siblings } = await adBriefs._supabase
          .from("ad_briefs").select("*")
          .eq("telegram_chat_id", Number(sourceChatId))
          .ilike("client", dbBriefForBackfill.client)
          .neq("id", dbBriefForBackfill.id);
        let best = null, bestScore = 0;
        for (const s of (siblings || [])) {
          let score = (s.shared_media || []).length;
          try {
            const sp = await adBriefs.getBriefPages(s.id);
            score += sp.reduce((a, p) => a + (p.page_media?.length || 0), 0);
          } catch (_) {}
          if (score > bestScore) { bestScore = score; best = s; }
        }
        if (best && bestScore > 0) {
          console.log(`[adHandler] 🔁 /replay: resolved copy had no media — switching to richer sibling copy (msg ${best.telegram_message_id}, ${bestScore} media items)`);
          dbBriefForBackfill = best;
        }
      }
    } catch (err) {
      console.error(`[adHandler] /replay richest-copy fallback (non-fatal): ${err.message}`);
    }
  }

  if (dbBriefForBackfill) {
    const dbPages = await adBriefs.getBriefPages(dbBriefForBackfill.id);
    for (const p of dbPages) dbPagesByHandle.set(p.page_handle, p);
    console.log(`[adHandler] 🔁 /replay: backfill enabled — ${dbPages.length} DB page rows linked to brief`);
  }

  // ── Cover-pick re-forward shortcut ───────────────────────────────────────
  // If this brief already has a fully-assigned cover→page session, the correct
  // re-forward is that saved mapping — it forwards covers by message_id and
  // writes NO sheets, so the already-correct sheet rows stay put. Crucial for
  // briefs recovered via /catchup whose media isn't in the buffer (a buffer
  // re-scan would find nothing). Returns false if there's no assigned session,
  // so normal briefs fall through to the standard re-scan forward below.
  if (dbBriefForBackfill?.id) {
    const { replayCoverForward } = require("./resolveHandler");
    if (await replayCoverForward(ctx, dbBriefForBackfill.id)) return;
  }

  // ALWAYS live-re-read the brief's own block from chat history (clears the
  // chat buffer first, then injects only this brief's block). Critical: the
  // shared buffer accumulates pollution from prior /catchup + /replay
  // re-injections, so even when the brief IS in the buffer, scanning it sweeps
  // in OTHER briefs' creatives (the "mixed covers in the picker" bug). Doing
  // the clean re-read unconditionally guarantees the bundle scan sees exactly
  // this brief. /replay stays forward-only (DB row exists → no sheet writes).
  // Best-effort: if the user session is down, fall through to the raw buffer.
  try {
    const { reinjectBriefWindow } = require("./catchupHandler");
    const got = await reinjectBriefWindow(sourceChatId, briefMessageId);
    console.log(`[adHandler] /replay clean re-read brief ${briefMessageId} (${got ? "ok" : "not found in history"})`);
  } catch (e) {
    console.warn(`[adHandler] /replay live re-read skipped: ${e.message}`);
  }

  // Re-build bundles from the messageBuffer (same logic as initial processing).
  // Same getStandardBundle fallback as the main handler so /replay handles
  // 6+ slide carousels without dropping early slides.
  // Scanner output is canonicalized against the registry so the
  // forwarder's parsedList-vs-byHandle lookup never misses on typo'd
  // raw handles in Host lines / filenames / labels.
  // Run all three scanners, filter each to THIS brief's pages, and pick the one
  // covering the MOST pages (drops orphan @-named covers / labels and prevents a
  // stray collab "Host:" line from an adjacent brief hijacking the brief — see
  // the live-handler block for the full rationale).
  const collabBundles    = filterBundleToBriefPages(canonicalizeBundleHandles(getCollabBundlesByPage(sourceChatId, briefMessageId)), briefHandles);
  const filenameBundles  = filterBundleToBriefPages(canonicalizeBundleHandles(getFilenameBundlesByPage(sourceChatId, briefMessageId)), briefHandles);
  const labelBundles     = filterBundleToBriefPages(canonicalizeBundleHandles(getContentBundlesByPage(sourceChatId, briefMessageId)), briefHandles);
  const collabCov   = collabBundles?.byHandle.size   || 0;
  const filenameCov = filenameBundles?.byHandle.size || 0;
  const labelCov    = labelBundles?.byHandle.size    || 0;
  const useCollab        = collabCov   > 0 && collabCov   >= filenameCov && collabCov >= labelCov;
  const useFilenames     = !useCollab && filenameCov > 0 && filenameCov >= labelCov;
  const useLabels        = !useCollab && !useFilenames && labelCov > 0;
  const standardBundle   = (!useCollab && !useFilenames && !useLabels)
                         ? getStandardBundle(sourceChatId, briefMessageId)
                         : null;
  const activeBundle     = useCollab    ? collabBundles
                         : useFilenames ? filenameBundles
                         : useLabels    ? labelBundles
                         : standardBundle;
  const sharedBundle     = activeBundle?.shared || { media: [], caption: null };
  const fallbackMedia    = (sharedBundle.media.length === 0 && !useCollab && !useFilenames && !useLabels)
    ? getPrecedingMessages(sourceChatId, briefMessageId, 4)
        .filter((m) => m.photo || m.video || m.document || m.animation)
    : [];

  const format = useCollab ? "collab" : useFilenames ? "filename" : useLabels ? "label" : "standard";
  const hasMediaInBuffer =
    (activeBundle && activeBundle.byHandle.size > 0) ||
    sharedBundle.media.length > 0 ||
    fallbackMedia.length > 0;

  // Refresh shared_caption + shared_media in ad_briefs from the current
  // buffer scan. Without this, Phase 3 (resolveHandler) reads stale
  // values OR null — and crucially, if Danielson edited the caption
  // after the original brief landed, this re-scan picks up the new text
  // (the buffer now tracks edits via bot.on("edited_message"), so the
  // scan output above reflects whatever's current in Telegram).
  if (dbBriefForBackfill?.id && adBriefs._supabase) {
    const sharedMediaRefs = sharedBundle.media.map(extractMediaRef).filter(Boolean);
    const newCaption      = sharedBundle.caption || null;
    if (newCaption || sharedMediaRefs.length > 0) {
      adBriefs._supabase
        .from("ad_briefs")
        .update({
          shared_caption: newCaption,
          shared_media:   sharedMediaRefs.length > 0 ? sharedMediaRefs : null,
          bundle_format:  format,
        })
        .eq("id", dbBriefForBackfill.id)
        .then(({ error }) => {
          if (error) console.error(`[adHandler] /replay refresh bundle: ${error.message}`);
          else console.log(`[adHandler] 🔁 /replay refreshed ad_briefs shared_caption + ${sharedMediaRefs.length} shared_media`);
        });
    }
  }

  // DB-backed media: if buffer is empty but we have JSONB page_media or
  // shared_media populated from a prior brief capture, we can still
  // re-attach media via sendPhoto/sendVideo using the stored file_ids.
  const hasMediaInDb =
    (dbBriefForBackfill?.shared_media?.length > 0) ||
    [...dbPagesByHandle.values()].some((p) => p.page_media?.length > 0);

  console.log(
    `[adHandler] 🔁 /replay triggered — brief msg ${briefMessageId}, ${ready.length} target handle(s), format: ${format}, ` +
    `attributed: ${activeBundle?.byHandle.size || 0}, shared media: ${sharedBundle.media.length}, fallback: ${fallbackMedia.length}, ` +
    `db media: ${hasMediaInDb ? "yes" : "no"}`,
  );

  if (!hasMediaInBuffer && !hasMediaInDb && !sharedBundle.caption && !dbBriefForBackfill?.shared_caption) {
    // Brief itself was found (otherwise we'd have errored out earlier) — what's
    // missing is the *media bundle* (covers / slides / caption). For text-only
    // briefs (e.g. Stake bet slips, where pages create their own clips) this
    // is the expected case, not an error. Phrase it accordingly.
    await ctx.reply(
      `ℹ️ No media bundle attached to this brief — forwarding the per-page brief text only.\n\n` +
      `(Normal for text-only campaigns like Stake bet slips. If media *was* expected, the brief is older than the bot's in-memory buffer and wasn't captured to DB.)`
    ).catch(() => {});
  }

  // ── Ambiguity gate (mirror of adHandler's pause logic) ──────────────────
  // If this brief is ambiguous (multi-page with unlabeled covers) and we
  // have a DB row, refuse to re-forward — would just blast wrong covers
  // again. Operator runs /resolve to assign first; Phase 3 (resolveHandler)
  // re-forwards with the correct mapping when assignments complete.
  //
  // Single-destination mode (RESULTS_CHAT_ID set): creative is forwarded once
  // to the Results feed as-is, never per-page — there's no cover→page mapping
  // to resolve, so skip the whole pause gate and forward directly below.
  if (!process.env.RESULTS_CHAT_ID && dbBriefForBackfill?.id && adBriefs._supabase) {
    const briefHandleCountRpl = ready.length;
    const useFilenamesRpl  = format === "filename";
    const isStandardRpl    = format === "standard";
    const useLabelsRpl     = format === "label";
    const attribCountRpl   = activeBundle?.byHandle.size || 0;
    const sharedCountRpl   = sharedBundle.media.length;
    const ambiguousPartialRpl   = useFilenamesRpl && briefHandleCountRpl > 1 && attribCountRpl < briefHandleCountRpl && sharedCountRpl > 0;
    const ambiguousNoLabelsRpl  = isStandardRpl && briefHandleCountRpl >= 2 && sharedCountRpl >= briefHandleCountRpl;
    const ambiguousLabelMissRpl = useLabelsRpl && briefHandleCountRpl > 1 && attribCountRpl < briefHandleCountRpl && sharedCountRpl > 0;
    if (ambiguousPartialRpl || ambiguousNoLabelsRpl || ambiguousLabelMissRpl) {
      // Look for an existing session for this brief
      const { data: existingSessions } = await adBriefs._supabase
        .from("pending_brief_assignments")
        .select("id, status, assignments, unattributed")
        .eq("brief_id", dbBriefForBackfill.id)
        .order("created_at", { ascending: false })
        .limit(1);
      let existing = existingSessions?.[0];
      const allAssigned = existing && (
        existing.status === "resolved"
        || (Array.isArray(existing.unattributed) && existing.unattributed.length > 0
            && Object.keys(existing.assignments || {}).length >= existing.unattributed.length)
      );
      // An UNSTARTED session (0 covers assigned) from a prior /replay is stale —
      // refresh it (delete + recreate a fresh picker below) instead of forcing
      // "/resolve to continue", so re-running /replay always yields a clean
      // picker built from the current (now de-polluted) buffer.
      if (existing && !allAssigned && Object.keys(existing.assignments || {}).length === 0) {
        await adBriefs._supabase.from("pending_brief_assignments").delete().eq("id", existing.id);
        console.log(`[adHandler] /replay refreshed stale 0-assigned session ${existing.id.slice(0, 8)}`);
        existing = null;
      }
      if (existing && !allAssigned) {
        await ctx.reply(
          `⏸️ This brief has an open assignment session — \`/resolve ${existing.id.slice(0, 8)}\` to continue.\n` +
          `Assigned so far: ${Object.keys(existing.assignments || {}).length}/${(existing.unattributed || []).length}.`,
          { parse_mode: "Markdown" }
        ).catch(() => {});
        return;
      }
      if (!existing) {
        // Create a new session — same shape as adHandler's pause block
        const unattributedRefs = sharedBundle.media.map((m, i) => {
          const ref = extractMediaRef(m);
          return ref ? { ...ref, idx: i, msg_id: m.message_id || `synth-${i}`, file_name: m.document?.file_name || m.video?.file_name || null } : null;
        }).filter(Boolean);
        const briefPagesArr = [...new Set(parsedList.map((p) => p.pageHandle?.toLowerCase()).filter(Boolean))];
        try {
          const { data: pba } = await adBriefs._supabase
            .from("pending_brief_assignments")
            .insert({
              brief_id:         dbBriefForBackfill.id,
              source_chat_id:   Number(sourceChatId),
              brief_message_id: briefMessageId,
              brief_text:       (briefText || "").slice(0, 1000),
              pages:            briefPagesArr,
              unattributed:     unattributedRefs,
              assignments:      {},
              status:           "awaiting",
              expires_at:       new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
            })
            .select()
            .single();
          if (pba) {
            // Send heads-up + auto-post the assignment UI right in /replay's
            // reply context. Operator never has to type /resolve manually.
            await ctx.reply(
              `⏸️ *Brief paused — assigning covers below*\n` +
              `─────────────────────────\n` +
              `*Pages:* ${briefHandleCountRpl} · *Unlabeled covers:* ${unattributedRefs.length}\n` +
              `*Type:* ${ambiguousNoLabelsRpl ? "no labels at all" : ambiguousLabelMissRpl ? "label-format misattribution" : "partial labels"}\n\n` +
              `Refusing to re-forward — would re-send wrong covers to every page.\n` +
              `Tap a page button under each cover below to assign. Phase 3 auto-forwards when all are done.`,
              { parse_mode: "Markdown" }
            ).catch(() => {});
            try {
              const { postAssignmentUI } = require("./resolveHandler");
              await postAssignmentUI(ctx.telegram, ctx.chat.id, pba.id);
            } catch (err) {
              console.error(`[adHandler] /replay auto-trigger UI failed: ${err.message}`);
              await ctx.reply(
                `⚠️ Couldn't auto-post UI (${err.message}). Run \`/resolve ${pba.id.slice(0, 8)}\` manually.`,
                { parse_mode: "Markdown" }
              ).catch(() => {});
            }
            return;
          }
        } catch (err) {
          console.error(`[adHandler] /replay pause-session create failed: ${err.message}`);
          // Fall through — better to forward than to silently fail
        }
      }
      // If allAssigned but we got here, fall through to forward (Phase 3
      // hook from resolveHandler will normally pre-empt, but allow manual
      // /replay to flush anyway).
    }
  }

  // Run forwarding loop
  let ok = 0;
  const errors = [];
  const forwardedDestinations = new Set();

  // Single-destination mode: re-forward the brief ONCE to the results chat
  // instead of per-page. Per-page sends + prior-forward cleanup are skipped
  // below; sheet backfill still runs for every page.
  const RESULTS_CHAT_ID = process.env.RESULTS_CHAT_ID;
  const singleDest = !!RESULTS_CHAT_ID;
  let resultsBriefMsgId = null;
  if (singleDest) {
    try {
      const sent = briefMessageId
        ? await ctx.telegram.forwardMessage(String(RESULTS_CHAT_ID), sourceChatId, briefMessageId)
        : (briefText ? await ctx.telegram.sendMessage(String(RESULTS_CHAT_ID), briefText) : null);
      resultsBriefMsgId = sent?.message_id ?? null;
      console.log(`[adHandler] ✅ /replay results: forwarded brief → ${RESULTS_CHAT_ID}`);
    } catch (e) {
      console.error(`[adHandler] ❌ /replay results forward (non-fatal): ${e.message}`);
    }
  }

  for (const handle of ready) {
    const destChatId = singleDest ? String(RESULTS_CHAT_ID) : String(pagesRegistry.getChatId(handle));
    if (!singleDest && forwardedDestinations.has(destChatId)) {
      console.log(`[adHandler]    ⏭️ /replay: skipping @${handle} — dest ${destChatId} already covered`);
      continue;
    }
    if (!singleDest) forwardedDestinations.add(destChatId);

    // Clean delete + resend: remove the bot's prior forwards for this
    // campaign in this page's chat BEFORE re-sending, so the page ends up
    // with exactly one correct copy (not the junk + the fix stacked).
    const replayClient = (parsedList?.[0]?.client) || dbBriefForBackfill?.client || null;
    if (!singleDest) await deletePriorCampaignForwards(ctx.telegram, sourceChatId, replayClient, handle, destChatId);

    // Collect ids we send this pass so we can persist the fresh set (and so
    // a future /replay or /update targets the right messages).
    const replayIds = [];

    const perPageBundle = activeBundle
      ? (activeBundle.byHandle.get(handle.toLowerCase()) || { media: [], caption: null })
      : { media: fallbackMedia, caption: null };

    // DB media fallback: when the buffer doesn't have the bundle (because
    // the brief aged out / was processed pre-deploy), fall back to
    // ad_brief_pages.page_media + ad_briefs.shared_media JSONB columns.
    // Each entry is { file_id, kind } → routes to sendPhoto/sendVideo/etc.
    const dbPageForMedia = dbPagesByHandle.get(handle.toLowerCase());
    const dbPerPageMedia = (!perPageBundle.media.length && dbPageForMedia?.page_media) || [];
    const dbSharedMedia  = (!sharedBundle.media.length && dbBriefForBackfill?.shared_media) || [];
    const dbPerPageCaption = !perPageBundle.caption && dbPageForMedia?.page_caption || null;
    const dbSharedCaption  = !sharedBundle.caption && dbBriefForBackfill?.shared_caption || null;

    try {
      if (singleDest) {
        // Brief already forwarded once to the results chat above — skip all
        // per-page sends; the sheet backfill below still runs.
        if (resultsBriefMsgId) replayIds.push(resultsBriefMsgId);
      } else {
      // 1. Per-page media — buffer (forwardMessage) OR DB (sendByKind)
      for (const m of perPageBundle.media) {
        try {
          const sent = await ctx.telegram.forwardMessage(destChatId, sourceChatId, m.message_id);
          if (sent?.message_id) replayIds.push(sent.message_id);
        } catch (err) {
          console.error(`[adHandler] ❌ /replay per-page msg ${m.message_id} → @${handle}: ${err.message}`);
        }
      }
      for (const ref of dbPerPageMedia) {
        try { const sent = await sendByKind(ctx.telegram, destChatId, ref); if (sent?.message_id) replayIds.push(sent.message_id); }
        catch (err) { console.error(`[adHandler] ❌ /replay per-page (DB) ${ref.kind} → @${handle}: ${err.message}`); }
      }
      const perPageTotal = perPageBundle.media.length + dbPerPageMedia.length;
      if (perPageTotal > 0) {
        console.log(`[adHandler] ✅ /replay forwarded ${perPageTotal} per-page msg(s) → @${handle} (buffer: ${perPageBundle.media.length}, DB: ${dbPerPageMedia.length})`);
      }

      // 2. Shared media — same two paths
      for (const m of sharedBundle.media) {
        try {
          const sent = await ctx.telegram.forwardMessage(destChatId, sourceChatId, m.message_id);
          if (sent?.message_id) replayIds.push(sent.message_id);
        } catch (err) {
          console.error(`[adHandler] ❌ /replay shared msg ${m.message_id} → @${handle}: ${err.message}`);
        }
      }
      for (const ref of dbSharedMedia) {
        try { const sent = await sendByKind(ctx.telegram, destChatId, ref); if (sent?.message_id) replayIds.push(sent.message_id); }
        catch (err) { console.error(`[adHandler] ❌ /replay shared (DB) ${ref.kind} → @${handle}: ${err.message}`); }
      }
      const sharedTotal = sharedBundle.media.length + dbSharedMedia.length;
      if (sharedTotal > 0) {
        console.log(`[adHandler] ✅ /replay forwarded ${sharedTotal} shared msg(s) → @${handle} (buffer: ${sharedBundle.media.length}, DB: ${dbSharedMedia.length})`);
      }

      // 3. Caption (per-page wins over shared) — buffer first, then DB.
      // Pick the first REAL caption, skipping bare-@handle junk so a cover whose
      // caption is just "@page" can't suppress the real shared caption.
      const captionToSend = [perPageBundle.caption, sharedBundle.caption, dbPerPageCaption, dbSharedCaption]
        .find((c) => c && !isBareHandleCaption(c)) || null;
      if (captionToSend) {
        const sent = await ctx.telegram.sendMessage(destChatId, captionToSend);
        if (sent?.message_id) replayIds.push(sent.message_id);
        console.log(`[adHandler] 💬 /replay caption sent → @${handle}`);
      }

      // 4. Per-page brief (rewritten to just this page's row)
      const parsedItem = parsedList.find((p) => p.pageHandle?.toLowerCase() === handle);
      const replayBriefMsgId = await forwardToPage(
        ctx.telegram, sourceChatId, briefMessageId, briefText, destChatId, handle, parsedItem,
      );
      if (replayBriefMsgId) replayIds.push(replayBriefMsgId); // brief last → updateHandler reads [length-1]
      }

      // ── Backfill missing sheet rows ─────────────────────────────────────
      // If the original processing missed a sheet write (quota error,
      // network blip, etc.), DB will have null master_sheet_row /
      // page_sheet_row on the corresponding ad_brief_pages row. Now that
      // we're successfully forwarding, re-attempt those writes using the
      // date-aware insertRowByDate. Failures here are non-fatal — log,
      // don't abort the rest of the loop.
      const dbPage = dbPagesByHandle.get(handle.toLowerCase());
      if (dbPage && parsedItem) {
        // Master sheet backfill
        if (MASTER_SHEET_ID && !dbPage.master_sheet_row && !PLACEHOLDER_PATTERN.test(MASTER_SHEET_ID)) {
          try {
            const appendOpts = {
              v2: parsedItem, dateStr: parsedItem.datePosted,
              persistRow: (r) => adBriefs.updatePageSheetRows(dbPage.id, { masterSheetRow: r }).catch(() => {}),
            };
            const rowNum = await insertRowByDate(MASTER_SHEET_ID, TAB_NAME, buildRow(parsedItem), appendOpts);
            if (rowNum) {
              if (appendOpts.v2LedgerRow != null) adBriefs.updatePageSheetRows(dbPage.id, { ledgerSheetRow: appendOpts.v2LedgerRow }).catch(() => {});
              // Center-align the backfilled row to match the rest of the sheet
              applyCenterAlignmentBatch(MASTER_SHEET_ID, TAB_NAME, [rowNum], "K")
                .catch(() => {});
              console.log(`[adHandler] 🩹 /replay backfilled master sheet row ${rowNum} for @${handle}`);
            }
          } catch (err) {
            console.error(`[adHandler] ❌ /replay master backfill @${handle}: ${err.message}`);
          }
        }
        // Per-page sheet backfill
        if (!dbPage.page_sheet_row) {
          const sheetId = pagesRegistry.getSheetId(handle);
          if (sheetId && !PLACEHOLDER_PATTERN.test(sheetId)) {
            try {
              const rowNum = await insertRowByDate(
                sheetId, PAGE_TAB_NAME, await buildPageRowSnapped(sheetId, parsedItem),
                {
                  anchorColumn: "A", endColumn: "H", dateStr: parsedItem.datePosted,
                  persistRow: (r) => adBriefs.updatePageSheetRows(dbPage.id, { pageSheetRow: r }).catch(() => {}),
                },
              );
              if (rowNum) {
                applyCenterAlignmentBatch(sheetId, PAGE_TAB_NAME, [rowNum], "H").catch(() => {});
                console.log(`[adHandler] 🩹 /replay backfilled per-page row ${rowNum} for @${handle}`);
              }
            } catch (err) {
              console.error(`[adHandler] ❌ /replay page backfill @${handle}: ${err.message}`);
            }
          }
        }
        // Mark forwarded in DB (covers both first-time successful forwards
        // and re-replays of previously-failed forwards). Persist the FRESH
        // message-id set from this replay so the next /replay cleans these
        // (not the now-deleted old ones) and /update edits the right brief.
        // Sheet row numbers aren't re-sent: they were saved at write time,
        // and this dbPage snapshot could be stale if a late-dated insert
        // shifted them during the replay.
        adBriefs.markPageForwarded(dbPage.id, {
          messageIds:     replayIds.length > 0 ? replayIds : null,
        }).catch(() => {});
      }

      ok++;
      console.log(`[adHandler] ✅ /replay complete for @${handle}`);
    } catch (err) {
      errors.push({ handle, msg: err.message });
      console.error(`[adHandler] ❌ /replay @${handle}: ${err.message}`);
    }
  }

  // Reply with summary
  let reply = `🔁 *Replay summary*: ${ok}/${ready.length} sent`;
  if (errors.length > 0) {
    reply += `\n\n*Failures*:\n` + errors.map((e) => `• @${e.handle}: \`${e.msg.slice(0, 100)}\``).join("\n");
  }
  if (ready.length < targetHandles.length) {
    const skipped = targetHandles.filter((h) => !ready.includes(h));
    reply += `\n\n*Skipped* (not enabled or no chat): ${skipped.map((h) => "@" + h).join(", ")}`;
  }
  await ctx.reply(reply, { parse_mode: "Markdown" }).catch(() => {});
}

/**
 * /syncsheets — write any missing sheet rows for briefs captured in DB.
 *
 * Walks ad_brief_pages for entries with NULL master_sheet_row or
 * NULL page_sheet_row, rebuilds the rows from the joined brief data,
 * writes them into their date sections via insertRowByDate,
 * and writes the resulting row numbers back to DB.
 *
 * Idempotent — only writes when the corresponding sheet_row column is
 * still NULL. Re-runs are safe.
 *
 * No Telegram re-forwarding (unlike /replay) — sheets only. Use when
 * the chat-side outcome is already fine and you just need the books
 * caught up.
 *
 * Usage:
 *   /syncsheets                       — fix everything that's missing
 *   /syncsheets FashionNova           — fix only briefs matching client name
 *   /syncsheets Stake BET SLIP Day 5  — multi-word filter works
 */
async function handleSyncSheetsCommand(ctx) {
  // Same admin gate as /replay
  const adminId = parseInt(process.env.WIZARD_ADMIN_USER_ID || "0", 10);
  if (adminId && ctx.from?.id !== adminId) {
    console.log(`[adHandler] /syncsheets denied — user ${ctx.from?.id} is not admin (${adminId})`);
    return;
  }

  const cmdText = (ctx.message?.text || "").trim();
  const clientFilter = cmdText.replace(/^\/syncsheets\s*/i, "").trim() || null;

  // Single Telegram message that we edit as we go — gives Connor live
  // progress instead of staring at a stuck "Scanning..." for 30+ seconds.
  // Telegram editMessageText is cheap (rate-limited at ~30/min per chat,
  // we update ~5 times max).
  const statusMsg = await ctx.reply(
    `⏳ Scanning DB for incomplete sheet writes${clientFilter ? ` matching "${clientFilter}"` : ""}…`
  ).catch(() => null);

  const editStatus = async (text) => {
    if (!statusMsg) return;
    try {
      await ctx.telegram.editMessageText(
        ctx.chat.id, statusMsg.message_id, undefined, text,
        { parse_mode: "Markdown" }
      );
    } catch (err) {
      // 400 Bad Request: message is not modified → no-op, ignore
      if (!/not modified/i.test(err.message || "")) {
        console.error(`[adHandler] /syncsheets editStatus: ${err.message}`);
      }
    }
  };

  const incomplete = await adBriefs.findIncompletePages({ clientFilter });
  if (incomplete.length === 0) {
    await editStatus("✅ *Nothing to sync* — every captured brief has both sheet rows populated.");
    return;
  }

  console.log(`[adHandler] 🩹 /syncsheets — ${incomplete.length} incomplete page row(s) to backfill`);
  await editStatus(
    `🔍 Found *${incomplete.length}* incomplete row(s)${clientFilter ? ` matching \`${clientFilter}\`` : ""}\n` +
    `🛠️  Processing… (rate-limited to ~50 API calls/min, est. ${Math.ceil(incomplete.length * 4 / 50)} min)`
  );

  let masterWritten = 0, masterAlreadyOk = 0, masterFailed = 0;
  let pageWritten   = 0, pageAlreadyOk   = 0, pageFailed   = 0, pageSkippedNoSheet = 0;
  const errors = [];
  // Collect master rows that need Forwarded ✅ — pages that DB shows as
  // forwarded but whose master row was just written by us (so the
  // original markForwarded batched never saw the row number).
  const masterRowsToTickForwarded = [];

  let processed = 0;
  let lastProgressEdit = Date.now();
  for (const row of incomplete) {
    const brief = row.brief;
    if (!brief) { errors.push(`@${row.page_handle}: missing brief join`); processed++; continue; }

    // Edit the status message every ~5 seconds so Connor sees motion.
    // Telegram allows up to 30 edits/min/message — we're well under that.
    if (Date.now() - lastProgressEdit > 5000) {
      const pct = Math.round((processed / incomplete.length) * 100);
      editStatus(
        `🛠️  *Backfilling sheets* — ${processed}/${incomplete.length} (${pct}%)\n` +
        `Master: ${masterWritten} written · Per-page: ${pageWritten} written` +
        (masterFailed + pageFailed > 0 ? ` · ${masterFailed + pageFailed} failed` : "")
      ).catch(() => {});
      lastProgressEdit = Date.now();
    }

    // Build a parsed-item shape that matches what buildRow/buildPageRow expect.
    // If DB shows this page was Posted-on (regardless of whether the master
    // row existed at the time), set status=Live so the backfilled master
    // row lands correctly instead of Scheduled.
    const parsedItem = {
      client:       brief.client,
      category:     brief.category,
      adPrice:      row.page_price,
      pageHandle:   row.page_handle,
      bulkNum:      row.bulk_num,
      postType:     brief.post_type,
      postDuration: brief.post_duration,
      nif:          brief.nif,
      datePosted:   brief.date_posted,
      timeMST:      brief.time_mst,
      status:       row.posted_at ? "Live" : "Scheduled",
    };

    // ── Master sheet backfill ───────────────────────────────────────────
    if (!row.master_sheet_row && MASTER_SHEET_ID && !PLACEHOLDER_PATTERN.test(MASTER_SHEET_ID)) {
      try {
        const appendOpts = {
          v2: parsedItem, dateStr: parsedItem.datePosted,
          persistRow: (r) => adBriefs.updatePageSheetRows(row.id, { masterSheetRow: r }),
        };
        const rowNum = await insertRowByDate(MASTER_SHEET_ID, TAB_NAME, buildRow(parsedItem), appendOpts);
        if (rowNum) {
          if (appendOpts.v2LedgerRow != null) await adBriefs.updatePageSheetRows(row.id, { ledgerSheetRow: appendOpts.v2LedgerRow });
          applyCenterAlignmentBatch(MASTER_SHEET_ID, TAB_NAME, [rowNum], "K").catch(() => {});
          masterWritten++;
          console.log(`[adHandler] 🩹 /syncsheets: master row ${rowNum} → ${brief.client} / @${row.page_handle}`);
          // If the page was already forwarded (per DB), the original
          // markForwardedBatch never saw this row number (sheet write
          // had failed at that point). Queue for batched tick at end.
          // Keep the insert seq: a later (earlier-dated) backfill in this
          // same run can push this row down before the tick fires.
          if (row.forwarded_at) masterRowsToTickForwarded.push({ row: rowNum, seq: appendOpts.rowSeq });
        }
      } catch (err) {
        masterFailed++;
        const msg = `master @${row.page_handle} (${brief.client}): ${err.message}`;
        errors.push(msg);
        console.error(`[adHandler] ❌ /syncsheets ${msg}`);
      }
    } else if (row.master_sheet_row) {
      masterAlreadyOk++;
    }

    // ── Per-page sheet backfill ─────────────────────────────────────────
    // Safety guard: if the page was already forwarded (forwarded_at set),
    // the bot's brief-processing path already reached + completed the
    // per-page sheet write loop — so a row DOES exist in the per-page
    // sheet, even though the inline DB persist may have failed (the silent-
    // failure bug fixed in 8f497b2). Re-writing here would create a
    // DUPLICATE row. Skip with a note instead.
    if (!row.page_sheet_row && row.forwarded_at) {
      console.log(`[adHandler] ⏭️ /syncsheets: skipping per-page write for @${row.page_handle} — forwarded_at set, row likely exists in sheet but DB lost track`);
      pageAlreadyOk++;
      processed++;
      continue;
    }
    if (!row.page_sheet_row) {
      // Fuzzy-resolve in case the DB row has a typo'd handle (e.g.
      // historical @dankquilius vs registered @dankquillius). Avoids
      // skipping per-page writes for recoverable misspellings.
      const canonicalHandle = pagesRegistry.resolveHandle(row.page_handle) || row.page_handle;
      const sheetId = pagesRegistry.getSheetId(canonicalHandle);
      if (!sheetId || PLACEHOLDER_PATTERN.test(sheetId)) {
        pageSkippedNoSheet++;
        console.warn(`[adHandler] ⚠️ /syncsheets: no sheet_id for @${row.page_handle} — skipping per-page`);
        processed++;
        continue;
      }
      try {
        const rowNum = await insertRowByDate(sheetId, PAGE_TAB_NAME, await buildPageRowSnapped(sheetId, parsedItem), {
          anchorColumn: "A", endColumn: "H", dateStr: parsedItem.datePosted,
          persistRow: (r) => adBriefs.updatePageSheetRows(row.id, { pageSheetRow: r }),
        });
        if (rowNum) {
          applyCenterAlignmentBatch(sheetId, PAGE_TAB_NAME, [rowNum], "H").catch(() => {});
          pageWritten++;
          console.log(`[adHandler] 🩹 /syncsheets: page row ${rowNum} → @${row.page_handle} (${brief.client})`);
        }
      } catch (err) {
        pageFailed++;
        const msg = `page @${row.page_handle} (${brief.client}): ${err.message}`;
        errors.push(msg);
        console.error(`[adHandler] ❌ /syncsheets ${msg}`);
      }
    } else {
      pageAlreadyOk++;
    }
    processed++;
  }

  // Tick Forwarded ✅ on master rows that were already forwarded per DB
  // but whose row number wasn't known when the original markForwardedBatch
  // ran. Batched into one API call to stay efficient.
  let forwardedTicked = 0;
  if (masterRowsToTickForwarded.length > 0 && MASTER_SHEET_ID) {
    try {
      await markForwardedBatch(MASTER_SHEET_ID, TAB_NAME,
        masterRowsToTickForwarded.map((t) => currentRowNumber(MASTER_SHEET_ID, TAB_NAME, t.row, t.seq)));
      forwardedTicked = masterRowsToTickForwarded.length;
      console.log(`[adHandler] 🩹 /syncsheets: ticked ${forwardedTicked} Forwarded checkbox(es)`);
    } catch (err) {
      console.error(`[adHandler] ❌ /syncsheets markForwarded: ${err.message}`);
      errors.push(`markForwarded: ${err.message}`);
    }
  }

  // Build a human summary
  const lines = [
    `🩹 *SyncSheets done*${clientFilter ? ` (filter: \`${clientFilter}\`)` : ""}`,
    "",
    `*Master sheet*:`,
    `  ✅ wrote ${masterWritten}`,
    `  ⏭️  already ok ${masterAlreadyOk}`,
    masterFailed > 0 ? `  ❌ failed ${masterFailed}` : null,
    forwardedTicked > 0 ? `  ✅ ticked Forwarded ${forwardedTicked}` : null,
    "",
    `*Per-page sheets*:`,
    `  ✅ wrote ${pageWritten}`,
    `  ⏭️  already ok ${pageAlreadyOk}`,
    pageSkippedNoSheet > 0 ? `  ⚠️  no sheet_id ${pageSkippedNoSheet}` : null,
    pageFailed > 0 ? `  ❌ failed ${pageFailed}` : null,
  ].filter(Boolean);
  if (errors.length > 0) {
    lines.push("", "*First few errors*:");
    errors.slice(0, 5).forEach((e) => lines.push(`• \`${e.slice(0, 150)}\``));
    if (errors.length > 5) lines.push(`…and ${errors.length - 5} more (see logs)`);
  }
  // Edit the status message we've been updating throughout; fall back to a
  // new reply if the original message couldn't be edited (e.g. it was
  // deleted manually).
  if (statusMsg) {
    await editStatus(lines.join("\n"));
  } else {
    await ctx.reply(lines.join("\n"), { parse_mode: "Markdown" }).catch(() => {});
  }
}

/**
 * /centersheets — one-time column-wide center alignment on master sheet
 * + every configured per-page sheet. New rows inherit center alignment
 * from the column going forward, so the bot never has to apply per-row
 * formatting again (which was blowing the Sheets API quota).
 *
 * Throttled to 1 sheet per second to stay safely under 60/min read +
 * write quota — a 60-sheet pass takes ~60s, runs in the background.
 *
 * Usage:
 *   /centersheets         — format master + all per-page sheets
 *   /centersheets master  — master sheet only (fast)
 */
async function handleCenterSheetsCommand(ctx) {
  const adminId = parseInt(process.env.WIZARD_ADMIN_USER_ID || "0", 10);
  if (adminId && ctx.from?.id !== adminId) return;

  const cmdText = (ctx.message?.text || "").trim();
  const masterOnly = /master/i.test(cmdText);

  // Live-edited status message (same pattern as /syncsheets)
  const statusMsg = await ctx.reply(
    `⏳ Applying column-wide center alignment${masterOnly ? " to master sheet" : " (master + all per-page sheets)"}…`
  ).catch(() => null);
  const editStatus = async (text) => {
    if (!statusMsg) return;
    try {
      await ctx.telegram.editMessageText(
        ctx.chat.id, statusMsg.message_id, undefined, text, { parse_mode: "Markdown" }
      );
    } catch (err) {
      if (!/not modified/i.test(err.message || "")) {
        console.error(`[adHandler] /centersheets editStatus: ${err.message}`);
      }
    }
  };

  let ok = 0, failed = 0;
  const errors = [];

  // Master sheet
  if (MASTER_SHEET_ID && !PLACEHOLDER_PATTERN.test(MASTER_SHEET_ID)) {
    try {
      await applyColumnCenterAlignment(MASTER_SHEET_ID, TAB_NAME, "K");
      ok++;
      console.log(`[adHandler] 🎨 /centersheets: master sheet done`);
    } catch (err) {
      failed++;
      errors.push(`master: ${err.message}`);
      console.error(`[adHandler] ❌ /centersheets master: ${err.message}`);
    }
  }

  if (!masterOnly) {
    // Per-page sheets — one at a time, throttled
    const allPages = pagesRegistry.listAllSync ? pagesRegistry.listAllSync() : [];
    const targets = allPages.filter((p) => p.sheet_id && !PLACEHOLDER_PATTERN.test(p.sheet_id));
    console.log(`[adHandler] 🎨 /centersheets: ${targets.length} per-page sheets to format`);

    await editStatus(
      `🎨 *CenterSheets in progress*\n` +
      `Master: ✅\n` +
      `Per-page: 0/${targets.length} (est. ~${Math.ceil(targets.length / 50)} min)`
    );

    let lastProgressEdit = Date.now();
    let processed = 0;
    for (const page of targets) {
      try {
        await applyColumnCenterAlignment(page.sheet_id, PAGE_TAB_NAME, "H");
        ok++;
        console.log(`[adHandler] 🎨 /centersheets: @${page.handle} done`);
      } catch (err) {
        failed++;
        errors.push(`@${page.handle}: ${err.message}`);
        console.error(`[adHandler] ❌ /centersheets @${page.handle}: ${err.message}`);
      }
      processed++;
      // Edit progress every ~5s
      if (Date.now() - lastProgressEdit > 5000) {
        editStatus(
          `🎨 *CenterSheets in progress*\n` +
          `Master: ✅\n` +
          `Per-page: ${processed}/${targets.length}${failed > 0 ? ` · ${failed} failed` : ""}`
        ).catch(() => {});
        lastProgressEdit = Date.now();
      }
      // Throttle is now handled by the API rate limiter (50/min) inside
      // sheets.js — no extra setTimeout needed here.
    }
  }

  const lines = [
    `🎨 *CenterSheets done*${masterOnly ? " (master only)" : ""}`,
    "",
    `✅ formatted: ${ok}`,
    failed > 0 ? `❌ failed: ${failed}` : null,
  ].filter(Boolean);
  if (errors.length > 0) {
    lines.push("", "*Errors*:");
    errors.slice(0, 10).forEach((e) => lines.push(`• \`${e.slice(0, 150)}\``));
    if (errors.length > 10) lines.push(`…and ${errors.length - 10} more (see logs)`);
  }
  if (statusMsg) {
    await editStatus(lines.join("\n"));
  } else {
    await ctx.reply(lines.join("\n"), { parse_mode: "Markdown" }).catch(() => {});
  }
}

/**
 * /briefai [days] — review the Brief-AI shadow log. Read-only: shows how often
 * the LLM's read of each brief agreed with the live heuristics, and lists the
 * recent disagreements (caption dropped / suspect / mismatch / creative-count).
 * This is the "come back in a few days and see what's happening" surface — the
 * data lives in brief_ai_shadow_log, this just summarizes it on demand.
 */
async function handleBriefAICommand(ctx) {
  const adminId = parseInt(process.env.WIZARD_ADMIN_USER_ID || "0", 10);
  if (adminId && ctx.from?.id !== adminId) return;

  const m = (ctx.message?.text || "").match(/\/briefai(?:@\w+)?\s+(\d{1,3})/i);
  const days = m ? Math.min(parseInt(m[1], 10) || 7, 90) : 7;

  if (!briefAI.SHADOW_ENABLED) {
    await ctx.reply("⚠️ Brief-AI shadow is OFF (set BRIEF_AI_SHADOW=true). No data is being collected.").catch(() => {});
    return;
  }

  const s = await briefAI.summarize(days, 20);
  if (!s) { await ctx.reply("⚠️ Could not read the shadow log (DB unavailable).").catch(() => {}); return; }
  if (s.total === 0) {
    await ctx.reply(`📊 *Brief-AI shadow* — last ${days}d\n\nNo briefs compared yet. The log fills as new briefs forward.`, { parse_mode: "Markdown" }).catch(() => {});
    return;
  }

  const rate = s.agreementRate != null ? `${(s.agreementRate * 100).toFixed(0)}%` : "—";
  const lines = [
    `📊 *Brief-AI shadow* — last ${days}d`,
    ``,
    `Compared: *${s.total}*  ·  agreed: *${s.agreed}*  ·  disagreed: *${s.disagreed}*`,
    `Agreement rate: *${rate}*`,
    ``,
    `Disagreements by type:`,
    `🟥 caption dropped: ${s.byKind.dropped}`,
    `🟧 caption suspect: ${s.byKind.suspect}`,
    `🟨 caption mismatch: ${s.byKind.mismatch}`,
    `🟦 creative count: ${s.byKind.count}`,
  ];
  if (s.recent.length) {
    lines.push(``, `*Recent disagreements:*`);
    for (const r of s.recent.slice(0, 12)) {
      const when = (r.created_at || "").slice(5, 16).replace("T", " ");
      const who = r.client || "?";
      const first = (r.diffs && r.diffs[0]) ? r.diffs[0].split("\n")[0] : "";
      lines.push(`• ${when} — ${who}: ${first}`);
    }
  }
  await ctx.reply(lines.join("\n"), { parse_mode: "Markdown" }).catch(async () => {
    await ctx.reply(lines.join("\n").replace(/[*_`]/g, "")).catch(() => {});
  });
}

/**
 * /sortsheets [@handle …] — re-sort per-page rev sheets chronologically by
 * date. With @handles, sorts only those (good for eyeballing one first).
 * Without, sorts every enabled per-page sheet. Master sheet is excluded.
 *
 * Safe: per-page price/date/status updates locate rows by client name, not
 * stored row number, so re-ordering never misdirects a later /update.
 */
async function handleSortSheetsCommand(ctx) {
  const adminId = parseInt(process.env.WIZARD_ADMIN_USER_ID || "0", 10);
  if (adminId && ctx.from?.id !== adminId) return;

  // Strip the command token + any "@botname" mention BEFORE parsing page
  // handles — otherwise "/sortsheets@bm_tracking_bot" (how you'd address the
  // bot in a multi-bot group like Monetization Team) gets misread as a page
  // filter for "@bm_tracking_bot" and matches nothing.
  const cmdText = (ctx.message?.text || "").trim().replace(/^\/sortsheets(?:@\w+)?\s*/i, "");
  const requested = (cmdText.match(/@([\w.]+)/g) || []).map((h) => h.slice(1).toLowerCase());

  const allPages = pagesRegistry.listAllSync ? pagesRegistry.listAllSync() : [];
  let targets = allPages.filter((p) => p.sheet_id && !PLACEHOLDER_PATTERN.test(p.sheet_id));
  if (requested.length > 0) {
    const want = new Set(requested.map((h) => pagesRegistry.resolveHandle(h) || h));
    targets = targets.filter((p) => want.has((p.handle || "").toLowerCase()));
  }

  if (targets.length === 0) {
    await ctx.reply("⚠️ No matching per-page sheets to sort.").catch(() => {});
    return;
  }

  const statusMsg = await ctx.reply(
    `⏳ Sorting ${targets.length} per-page sheet(s) chronologically by date…`
  ).catch(() => null);
  const editStatus = async (t) => {
    if (!statusMsg) return;
    try {
      await ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, undefined, t, { parse_mode: "Markdown" });
    } catch (err) {
      if (!/not modified/i.test(err.message || "")) console.error(`[adHandler] /sortsheets editStatus: ${err.message}`);
    }
  };

  let sorted = 0, skipped = 0, failed = 0, processed = 0;
  const errors = [], skippedList = [];
  let lastEdit = Date.now();

  for (const page of targets) {
    try {
      const res = await sortSheetByDate(page.sheet_id, PAGE_TAB_NAME);
      if (res.sorted) {
        sorted++;
        console.log(`[adHandler] 🔢 /sortsheets @${page.handle}: sorted ${res.rows} rows`);
      } else {
        skipped++;
        skippedList.push(`@${page.handle} — ${res.reason}`);
        console.log(`[adHandler] ⏭️ /sortsheets @${page.handle}: skipped (${res.reason})`);
      }
    } catch (err) {
      failed++;
      errors.push(`@${page.handle}: ${err.message}`);
      console.error(`[adHandler] ❌ /sortsheets @${page.handle}: ${err.message}`);
    }
    processed++;
    if (Date.now() - lastEdit > 5000) {
      editStatus(`🔢 *Sorting sheets*\n${processed}/${targets.length} done · ${sorted} sorted${skipped ? ` · ${skipped} skipped` : ""}${failed ? ` · ${failed} failed` : ""}`).catch(() => {});
      lastEdit = Date.now();
    }
  }

  const lines = [
    `🔢 *SortSheets done*`,
    "",
    `✅ sorted: ${sorted}`,
    skipped > 0 ? `⏭️ skipped: ${skipped} (no dated rows / <2 rows)` : null,
    failed > 0 ? `❌ failed: ${failed}` : null,
  ].filter(Boolean);
  if (skippedList.length > 0) {
    lines.push("", "*Skipped (nothing to sort — 0–1 dated rows):*");
    skippedList.slice(0, 25).forEach((s) => lines.push(`• ${s}`));
    if (skippedList.length > 25) lines.push(`…and ${skippedList.length - 25} more`);
    lines.push("_If a BUSY page is here, its dates aren't parsing in col D → check /auditcols._");
  }
  if (errors.length > 0) {
    lines.push("", "*Errors*:");
    errors.slice(0, 10).forEach((e) => lines.push(`• \`${e.slice(0, 150)}\``));
    if (errors.length > 10) lines.push(`…and ${errors.length - 10} more (see logs)`);
  }
  if (statusMsg) await editStatus(lines.join("\n"));
  else await ctx.reply(lines.join("\n"), { parse_mode: "Markdown" }).catch(() => {});
}

const _MONTHS = { jan:1, feb:2, mar:3, apr:4, may:5, jun:6, jul:7, aug:8, sep:9, oct:10, nov:11, dec:12,
  january:1, february:2, march:3, april:4, june:6, july:7, august:8, september:9, october:10, november:11, december:12 };
const _MONTH_NAMES = ["", "January","February","March","April","May","June","July","August","September","October","November","December"];

/**
 * /bonus [M/D or M/D/YY] + pasted "$amount  @page" lines — bulk-write monthly
 * bonus payouts directly into each page's P/L sheet ONLY (never the master
 * ad-overview). Each row: client "IG Payout (Instagram Bonus)", Ad Type
 * "Bonus", date "Tue 6/30/26" (weekday, no comma), price = the amount — so the
 * /revenue + /reconcile classifiers treat it as non-ad bonus, not a placement.
 * Dated to the given day (default = last day of the prior month), then the
 * touched sheets are re-sorted so it lands in date order.
 *
 * Skips $0 / #VALUE! lines and reports them; reports pages with no P/L sheet.
 * Stopgap until the ledger revamp — deliberately does NOT touch the master.
 */
async function handleBonusCommand(ctx) {
  const adminId = parseInt(process.env.WIZARD_ADMIN_USER_ID || "0", 10);
  if (adminId && ctx.from?.id !== adminId) return;

  const raw = ctx.message?.text || "";
  const nl = raw.indexOf("\n");
  const header = (nl >= 0 ? raw.slice(0, nl) : raw).replace(/^\/bonus(?:@\w+)?\s*/i, "").trim();
  const body = nl >= 0 ? raw.slice(nl + 1) : "";

  // Date: explicit M/D[/YY] on the command line, else last day of prior month.
  let mo, day, yr;
  const dm = header.match(/(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?/);
  if (dm) {
    mo = +dm[1]; day = +dm[2];
    yr = dm[3] ? (+dm[3] < 100 ? 2000 + +dm[3] : +dm[3]) : 2026;
  } else {
    const now = new Date();
    const lastPrev = new Date(now.getFullYear(), now.getMonth(), 0); // day 0 = last day of prev month
    mo = lastPrev.getMonth() + 1; day = lastPrev.getDate(); yr = lastPrev.getFullYear();
  }
  const WD = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  // Per-page date format: "Tue 6/30/26" (weekday, NO comma).
  const dateStr = `${WD[new Date(yr, mo - 1, day).getDay()]} ${mo}/${day}/${String(yr).slice(-2)}`;

  if (!body.trim()) {
    await ctx.reply(
      "*Usage:* `/bonus [M/D]` then paste lines of `$amount  @page` (one per line).\n" +
      "Writes each into that page's P/L only (never master), dated end-of-month.\n" +
      "_Default date = last day of the prior month._",
      { parse_mode: "Markdown" },
    ).catch(() => {});
    return;
  }

  // Parse "$amount  @page" (order-agnostic) per line.
  const parsed = [];   // { handle, amount }
  const zero = [], bad = [];
  for (const line of body.split("\n").map((l) => l.trim()).filter(Boolean)) {
    const hm = line.match(/@([A-Za-z0-9._]+)/);
    if (!hm) continue;                                   // no @handle → skip silently (e.g. "Miscellaneous")
    const handle = hm[1];
    if (/#(VALUE|REF|N\/A|ERROR|DIV)/i.test(line)) { bad.push(handle); continue; }
    // Pull the number token, strip $ and thousands commas, then require a CLEAN
    // number — rejects malformed values like "1.31.32" (double decimal) instead
    // of silently grabbing "1.31".
    const numTok = line.replace(/@[A-Za-z0-9._]+/, "").match(/-?\$?\s*([\d.,]+)/);
    const cleaned = numTok ? numTok[1].replace(/,/g, "") : "";
    if (!/^\d+(?:\.\d+)?$/.test(cleaned)) { bad.push(handle); continue; }  // malformed / no number
    const amt = parseFloat(cleaned);
    if (!Number.isFinite(amt)) { bad.push(handle); continue; }
    if (amt === 0) { zero.push(handle); continue; }
    parsed.push({ handle, amount: amt });
  }

  if (parsed.length === 0) {
    await ctx.reply(`⚠️ No valid bonus lines found. (skipped ${zero.length} zero, ${bad.length} error)`).catch(() => {});
    return;
  }

  const statusMsg = await ctx.reply(
    `⏳ Writing ${parsed.length} bonus payout(s) → page P/Ls, dated ${dateStr} (not master)…`
  ).catch(() => null);

  const money = (n) => "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const bonusKey = `ig payout (instagram bonus)|${dateKeyOf(dateStr)}`;
  const written = [], noSheet = [], failed = [], already = [];
  const touchedSheets = new Set();
  let total = 0, done = 0, lastEdit = Date.now();
  console.log(`[bonus] start — ${parsed.length} page(s) for ${dateStr}`);

  for (const { handle, amount } of parsed) {
    const canonical = pagesRegistry.resolveHandle(handle) || handle;
    const sheetId = pagesRegistry.getSheetId(canonical);
    if (!sheetId || PLACEHOLDER_PATTERN.test(sheetId)) { noSheet.push(handle); done++; continue; }
    // Double-write guard: skip if this page already has a bonus row for this
    // date, so a re-run only fills gaps (never duplicates). Fail-open: if the
    // read errors, proceed to write rather than silently skip.
    try {
      const keys = await getClientDateKeys(sheetId, PAGE_TAB_NAME);
      if (keys.has(bonusKey)) { already.push(canonical); done++; continue; }
    } catch { /* fail-open → write */ }
    // A=Client, B=AdType, C=Bulk, D=Date, E=PostType, F=Duration, G=Price, H=Notes
    const row = ["IG Payout (Instagram Bonus)", "Bonus", "", dateStr, "", "", money(amount), ""];
    try {
      const rowNum = await insertRowByDate(sheetId, PAGE_TAB_NAME, row, { anchorColumn: "A", endColumn: "H", dateStr });
      if (rowNum) {
        applyCenterAlignmentBatch(sheetId, PAGE_TAB_NAME, [rowNum], "H").catch(() => {});
        written.push({ handle: canonical, amount });
        total += amount;
        touchedSheets.add(sheetId);
      } else { failed.push(handle); }
    } catch (err) { failed.push(handle); console.error(`[bonus] @${handle}: ${err.message}`); }
    done++;
    if (statusMsg && Date.now() - lastEdit > 5000) {
      await ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, undefined,
        `⏳ Bonus payouts… ${done}/${parsed.length}`, {}).catch(() => {});
      lastEdit = Date.now();
    }
  }

  console.log(`[bonus] writes done — written ${written.length}, already ${already.length}, noSheet ${noSheet.length}, failed ${failed.length}`);

  // POST THE SUMMARY *BEFORE* SORTING. Writes are the important part and are
  // now done + counted; posting first means a stalled sort (or a mid-run
  // restart) can never again orphan the run at "⏳ Writing…".
  const lines = [
    `💸 *Bonus payouts* — ${dateStr}`,
    ``,
    `✅ Written: *${written.length}* · total *${money(total)}*`,
    `_Page P/Ls only — master untouched._`,
  ];
  if (already.length)  lines.push(`↩️ Already had this date (skipped, no dupe): ${already.length}`);
  if (zero.length)     lines.push(`⚪ Skipped $0: ${zero.map((h) => "@" + h).join(", ")}`);
  if (bad.length)      lines.push(`⚠️ Skipped bad amount (fix + re-run): ${bad.map((h) => "@" + h).join(", ")}`);
  if (noSheet.length)  lines.push(`❓ No P/L sheet: ${noSheet.map((h) => "@" + h).join(", ")}`);
  if (failed.length)   lines.push(`❌ Write failed (safe to re-run): ${failed.map((h) => "@" + h).join(", ")}`);

  const out = lines.join("\n");
  if (statusMsg) await ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, undefined, out, { parse_mode: "Markdown" }).catch(() => {
    ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, undefined, out.replace(/[*_`]/g, "")).catch(() => {});
  });
  else await ctx.reply(out, { parse_mode: "Markdown" }).catch(() => {});

  // APPEND-ONLY: /bonus deliberately does NOT re-sort the touched sheets. A full
  // date-sort reorders EVERY existing row by its Date cell — which silently
  // undoes manual date fixes and re-clumps any rows that share a date (e.g. the
  // clobbered FashionNova rows all on 8/15 would group back together). New bonus
  // rows just land at the bottom; run /sortsheets by hand when the dates are
  // trusted and you actually want the sheet reordered.
  console.log(`[bonus] done — appended ${touchedSheets.size} sheet(s), no auto-sort`);
}

/**
 * /clips [M/D or M/D/YY] + pasted "$amount  @page  Campaign" lines — bulk-write
 * monthly CLIPPING revenue into each page's P/L ONLY (never the master), ONE
 * row per campaign. Each row: client = campaign name, Ad Type "Clipping", date
 * "Tue 6/30/26", price = amount — so /revenue + /reconcile treat it as clipping,
 * not a placement. Mirrors /bonus exactly (page P/Ls only, master untouched).
 * Per-(page × campaign × date) double-write guard so a re-run only fills gaps.
 */
async function handleClipsCommand(ctx) {
  const adminId = parseInt(process.env.WIZARD_ADMIN_USER_ID || "0", 10);
  if (adminId && ctx.from?.id !== adminId) return;

  const raw = ctx.message?.text || "";
  const nl = raw.indexOf("\n");
  const header = (nl >= 0 ? raw.slice(0, nl) : raw).replace(/^\/clips(?:@\w+)?\s*/i, "").trim();
  const body = nl >= 0 ? raw.slice(nl + 1) : "";

  // Date: explicit M/D[/YY] on the command line, else last day of prior month.
  let mo, day, yr;
  const dm = header.match(/(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?/);
  if (dm) {
    mo = +dm[1]; day = +dm[2];
    yr = dm[3] ? (+dm[3] < 100 ? 2000 + +dm[3] : +dm[3]) : 2026;
  } else {
    const now = new Date();
    const lastPrev = new Date(now.getFullYear(), now.getMonth(), 0);
    mo = lastPrev.getMonth() + 1; day = lastPrev.getDate(); yr = lastPrev.getFullYear();
  }
  const WD = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const dateStr = `${WD[new Date(yr, mo - 1, day).getDay()]} ${mo}/${day}/${String(yr).slice(-2)}`;

  if (!body.trim()) {
    await ctx.reply(
      "*Usage:* `/clips [M/D]` then paste lines of `$amount  @page  Campaign` (one per line).\n" +
      "Writes each as a Clipping row into that page's P/L only (never master), dated end-of-month.\n" +
      "_Campaign = everything after the amount + handle. Default date = last day of the prior month._",
      { parse_mode: "Markdown" },
    ).catch(() => {});
    return;
  }

  // Parse "$amount  @page  Campaign" per line. The amount MUST carry a $ — clip
  // campaign names can contain digits ("Persona 4"), so we anchor on the $ token
  // to avoid grabbing a stray number out of the campaign name.
  const parsed = [];   // { handle, amount, campaign }
  const zero = [], bad = [];
  for (const line of body.split("\n").map((l) => l.trim()).filter(Boolean)) {
    const hm = line.match(/@([A-Za-z0-9._]+)/);
    if (!hm) continue;                                   // no @handle → skip silently
    const handle = hm[1];
    if (/#(VALUE|REF|N\/A|ERROR|DIV)/i.test(line)) { bad.push(handle); continue; }
    const am = line.match(/\$\s*([\d,]+(?:\.\d+)?)/);
    if (!am) { bad.push(handle); continue; }
    const amt = parseFloat(am[1].replace(/,/g, ""));
    if (!Number.isFinite(amt)) { bad.push(handle); continue; }
    if (amt === 0) { zero.push(handle); continue; }
    const campaign = line.replace(hm[0], " ").replace(am[0], " ").replace(/\s+/g, " ").trim();
    if (!campaign) { bad.push(handle); continue; }        // a clip row needs a campaign name
    parsed.push({ handle, amount: amt, campaign });
  }

  if (parsed.length === 0) {
    await ctx.reply(`⚠️ No valid clip lines found. (skipped ${zero.length} zero, ${bad.length} error)`).catch(() => {});
    return;
  }

  const statusMsg = await ctx.reply(
    `⏳ Writing ${parsed.length} clip row(s) → page P/Ls, dated ${dateStr} (not master)…`
  ).catch(() => null);

  const money = (n) => "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const dKey = dateKeyOf(dateStr);
  const written = [], noSheet = [], failed = [], already = [];
  const touchedSheets = new Set();
  const keysCache = new Map();   // sheetId → Set("client|dateKey"), read once per sheet
  let total = 0, done = 0, lastEdit = Date.now();
  console.log(`[clips] start — ${parsed.length} row(s) for ${dateStr}`);

  for (const { handle, amount, campaign } of parsed) {
    const canonical = pagesRegistry.resolveHandle(handle) || handle;
    const sheetId = pagesRegistry.getSheetId(canonical);
    if (!sheetId || PLACEHOLDER_PATTERN.test(sheetId)) { noSheet.push(`@${handle} (${campaign})`); done++; continue; }
    // Per-(page × campaign × date) guard. Read each sheet's keys once + cache —
    // a page carries many clip rows this run. Fail-open on read error → write.
    let keys = keysCache.get(sheetId);
    if (!keys) {
      try { keys = await getClientDateKeys(sheetId, PAGE_TAB_NAME); }
      catch { keys = new Set(); }
      keysCache.set(sheetId, keys);
    }
    const clipKey = `${campaign.toLowerCase()}|${dKey}`;
    if (keys.has(clipKey)) { already.push(`@${canonical} (${campaign})`); done++; continue; }
    // A=Client, B=AdType, C=Bulk, D=Date, E=PostType, F=Duration, G=Price, H=Notes
    const row = [campaign, "Clipping", "", dateStr, "", "", money(amount), ""];
    try {
      const rowNum = await insertRowByDate(sheetId, PAGE_TAB_NAME, row, { anchorColumn: "A", endColumn: "H", dateStr });
      if (rowNum) {
        applyCenterAlignmentBatch(sheetId, PAGE_TAB_NAME, [rowNum], "H").catch(() => {});
        keys.add(clipKey);   // catch a duplicate campaign later in the same run
        written.push({ handle: canonical, campaign, amount });
        total += amount;
        touchedSheets.add(sheetId);
      } else { failed.push(`@${handle} (${campaign})`); }
    } catch (err) { failed.push(`@${handle} (${campaign})`); console.error(`[clips] @${handle} ${campaign}: ${err.message}`); }
    done++;
    if (statusMsg && Date.now() - lastEdit > 5000) {
      await ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, undefined,
        `⏳ Clip rows… ${done}/${parsed.length}`, {}).catch(() => {});
      lastEdit = Date.now();
    }
  }

  console.log(`[clips] writes done — written ${written.length}, already ${already.length}, noSheet ${noSheet.length}, failed ${failed.length}`);

  const pageSet = new Set(written.map((w) => w.handle));
  const lines = [
    `🎬 *Clipping payouts* — ${dateStr}`,
    ``,
    `✅ Written: *${written.length}* row(s) across *${pageSet.size}* page(s) · total *${money(total)}*`,
    `_Page P/Ls only — master untouched._`,
  ];
  if (already.length)  lines.push(`↩️ Already had this run (skipped, no dupe): ${already.length}`);
  if (zero.length)     lines.push(`⚪ Skipped $0: ${zero.length}`);
  if (bad.length)      lines.push(`⚠️ Skipped bad line (fix + re-run): ${bad.length}`);
  if (noSheet.length)  lines.push(`❓ No P/L sheet: ${noSheet.join(", ")}`);
  if (failed.length)   lines.push(`❌ Write failed (safe to re-run): ${failed.length}`);

  const out = lines.join("\n");
  if (statusMsg) await ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, undefined, out, { parse_mode: "Markdown" }).catch(() => {
    ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, undefined, out.replace(/[*_`]/g, "")).catch(() => {});
  });
  else await ctx.reply(out, { parse_mode: "Markdown" }).catch(() => {});

  // APPEND-ONLY: /clips deliberately does NOT re-sort the touched sheets. A full
  // date-sort reorders EVERY existing row by its Date cell — which silently
  // undoes manual date fixes and re-clumps rows sharing a date (this is what
  // re-grouped the FashionNova rows on 8/15). New clip rows just land at the
  // bottom; run /sortsheets by hand when you actually want the sheet reordered.
  console.log(`[clips] done — appended ${touchedSheets.size} sheet(s), no auto-sort`);
}

/**
 * /revenue <month> [year] — total the master sheet's Price column (H) for a
 * given month. Works for ANY month present in the sheet, including months
 * before DB tracking existed (e.g. May). Read-only. Reports total + top
 * clients. Defaults to the current-ish year (2026) if none given.
 */
async function handleRevenueCommand(ctx) {
  const adminId = parseInt(process.env.WIZARD_ADMIN_USER_ID || "0", 10);
  if (adminId && ctx.from?.id !== adminId) return;

  const arg = (ctx.message?.text || "").replace(/^\/revenue(?:@\w+)?\s*/i, "").trim().toLowerCase();
  const wantPages = /\b(pages?|pnl|full)\b/i.test(arg);   // also sum every page P/L
  const monthTok = arg.replace(/\b(pages?|pnl|full)\b/gi, "").match(/[a-z]+|\d{1,2}/)?.[0];
  const yearTok  = arg.match(/\b(20\d{2}|\d{2})\b(?!\/)/g)?.slice(-1)[0];
  let mo = null;
  if (monthTok) mo = /^\d+$/.test(monthTok) ? parseInt(monthTok, 10) : _MONTHS[monthTok];
  if (!mo || mo < 1 || mo > 12) {
    await ctx.reply("Usage: `/revenue <month> [year]`  — e.g. `/revenue may` or `/revenue 5 2026`", { parse_mode: "Markdown" }).catch(() => {});
    return;
  }
  let yr = 2026;
  if (yearTok) { yr = parseInt(yearTok, 10); if (yr < 100) yr += 2000; }

  if (!MASTER_SHEET_ID || PLACEHOLDER_PATTERN.test(MASTER_SHEET_ID)) {
    await ctx.reply("⚠️ MASTER_SHEET_ID not configured.").catch(() => {});
    return;
  }

  const statusMsg = await ctx.reply(`⏳ Totaling ${_MONTH_NAMES[mo]} ${yr} from the master sheet…`).catch(() => null);
  let rows;
  try {
    rows = await readMasterPlacements(MASTER_SHEET_ID, TAB_NAME);
  } catch (err) {
    console.error(`[adHandler] /revenue read error: ${err.message}`);
    if (statusMsg) await ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, undefined, `⚠️ Could not read master sheet: ${err.message}`).catch(() => {});
    return;
  }

  const inMonth = rows.filter((r) => r.mo === mo && r.yr === yr);
  const total = inMonth.reduce((s, r) => s + r.price, 0);
  const paid = inMonth.filter((r) => r.price > 0).length;

  // Optional: sum every page P/L for the month and cross-check vs master.
  // Split AD-revenue rows (comparable to the master ad-overview total) from
  // non-ad rows the page P/Ls carry but the ad tab doesn't — clipping, CPM,
  // IG/FB bonus payouts, designer fees, splits (often added retroactively).
  const NONAD = /\b(clip|clipping|cpm|bonus|payout|invideo|in-video|designer|design|split|kick)\b/i;
  const catOf = (c) => {
    const s = c.toLowerCase();
    if (/clip|cpm|invideo|in-video/.test(s)) return "Clipping / CPM";
    if (/bonus|payout/.test(s))             return "Bonus / Payout";
    if (/design/.test(s))                   return "Designer";
    if (/split|kick/.test(s))               return "Splits";
    return "Other";
  };
  let pageSum = null, pageOther = 0, otherRows = 0, pagesRead = 0, pagesFailed = 0, pageRows = 0;
  const otherByCat = new Map();    // category → { sum, rows }
  const otherByLabel = new Map();  // exact client label → { display, sum, rows }
  if (wantPages) {
    const allPages = (pagesRegistry.listAllSync ? pagesRegistry.listAllSync() : [])
      .filter((p) => p.sheet_id && !PLACEHOLDER_PATTERN.test(p.sheet_id));
    pageSum = 0;
    let lastEdit = Date.now(), done = 0;
    for (const pg of allPages) {
      try {
        for (const r of await readPagePlacements(pg.sheet_id, PAGE_TAB_NAME)) {
          if (r.mo !== mo || r.yr !== yr) continue;
          if (NONAD.test(r.client)) {
            pageOther += r.price; otherRows++;
            const c = catOf(r.client);
            const cc = otherByCat.get(c) || { sum: 0, rows: 0 }; cc.sum += r.price; cc.rows++; otherByCat.set(c, cc);
            const lk = r.client.trim().toLowerCase();
            const lc = otherByLabel.get(lk) || { display: r.client.trim(), sum: 0, rows: 0 }; lc.sum += r.price; lc.rows++; otherByLabel.set(lk, lc);
          } else { pageSum += r.price; pageRows++; }
        }
        pagesRead++;
      } catch (err) { pagesFailed++; console.error(`[revenue] P/L @${pg.handle}: ${err.message}`); }
      done++;
      if (statusMsg && Date.now() - lastEdit > 5000) {
        await ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, undefined,
          `⏳ Cross-checking page P/Ls… ${done}/${allPages.length}`, {}).catch(() => {});
        lastEdit = Date.now();
      }
    }
  }

  // Top clients (rolled up by leading brand token for readability).
  const fam = (c) => {
    const s = c.toLowerCase();
    if (s.startsWith("stake")) return "Stake";
    if (s.startsWith("algo agency")) return "Algo Agency";
    if (s.startsWith("karam")) return "Karam (music)";
    if (s.startsWith("ytk media")) return "YTK Media";
    if (s.startsWith("phil heave")) return "Phil Heave";
    if (s.includes("get engaged")) return "Get Engaged";
    if (s.startsWith("10k projects") || s.startsWith("10k projects")) return "10k Projects";
    if (s.startsWith("wve")) return "WVE";
    if (s.startsWith("umg")) return "UMG";
    if (s.startsWith("spencer")) return "Spencer";
    return c;
  };
  const byFam = new Map();
  for (const r of inMonth) byFam.set(fam(r.client), (byFam.get(fam(r.client)) || 0) + r.price);
  const top = [...byFam.entries()].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).slice(0, 12);

  const money = (n) => "$" + Math.round(n).toLocaleString("en-US");
  const lines = [
    `💰 *${_MONTH_NAMES[mo]} ${yr} revenue* (master sheet)`,
    ``,
    `Total: *${money(total)}*`,
    `Placements: ${inMonth.length} (${paid} paid)`,
    ``,
    `*Top clients:*`,
    ...top.map(([c, v], i) => `${i + 1}. ${c} — ${money(v)}`),
  ];
  if (wantPages && pageSum != null) {
    const delta = pageSum - total;
    lines.push(
      ``,
      `*Page-P/L cross-check* (${pagesRead} sheets${pagesFailed ? `, ${pagesFailed} unreadable` : ""}):`,
      `Master ad revenue: *${money(total)}*`,
      `Σ Page P/Ls (ads only): *${money(pageSum)}* (${pageRows} rows)`,
      `Δ vs master: *${delta >= 0 ? "+" : "−"}${money(Math.abs(delta))}*`,
      Math.abs(delta) < 1
        ? `✅ Ad revenue ties out master ↔ page P/Ls.`
        : `_Δ = ad rows in one but not the other. Run /reconcile to itemize._`,
    );
    // Categorize the excluded (page-P/L-only, non-ad) bucket instead of a lump sum.
    lines.push(``, `*Page-P/L-only (not ad revenue): ${money(pageOther)} · ${otherRows} rows*`);
    const catsSorted = [...otherByCat.entries()].sort((a, b) => b[1].sum - a[1].sum);
    for (const [c, v] of catsSorted) lines.push(`   • ${c}: ${money(v.sum)} (${v.rows})`);
    // Always fully surface anything that fell into "Other" — that's where a
    // mislabeled clipping/bonus row (or a miscategorized ad) would hide.
    const otherLabels = [...otherByLabel.values()]
      .filter((l) => catOf(l.display) === "Other")
      .sort((a, b) => b.sum - a.sum);
    if (otherLabels.length) {
      lines.push(`   _"Other" breakdown (verify these):_`);
      otherLabels.slice(0, 15).forEach((l) => lines.push(`      – ${l.display}: ${money(l.sum)} (${l.rows})`));
      if (otherLabels.length > 15) lines.push(`      …+${otherLabels.length - 15} more (see logs)`);
      console.log(`[revenue] page-only "Other" labels:`, JSON.stringify(otherLabels));
    }
    lines.push(`_(These sit on page P/Ls — often retroactive — and in the master's clipping/bonus tabs, not the ad overview.)_`);
  }
  if (statusMsg) {
    await ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, undefined, lines.join("\n"), { parse_mode: "Markdown" }).catch(async () => {
      await ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, undefined, lines.join("\n").replace(/[*_`]/g, "")).catch(() => {});
    });
  } else {
    await ctx.reply(lines.join("\n"), { parse_mode: "Markdown" }).catch(() => {});
  }
}

/**
 * /reconcile <month> [year] [@page …] — GROUND-TRUTH reconciliation. The
 * Internal Network Ads chat (what's actually live in there) is the source of
 * truth. For each (client × page) placement live in the chat, compare the count
 * against the master sheet — and, when specific @pages are given, against each
 * page's own P/L too. READ-ONLY: reports mismatches, changes nothing.
 *
 *   • With @pages → full three-way (chat vs master vs page P/L) for those pages.
 *   • Without    → chat vs master across every page (cheaper; no per-page reads).
 *
 * Mismatch types surfaced:
 *   chat > sheet  → sent in chat, missing from the sheet (untracked / lost)
 *   sheet > chat  → in the sheet but not live in the chat (phantom / manual dup)
 */
async function handleReconcileCommand(ctx) {
  const adminId = parseInt(process.env.WIZARD_ADMIN_USER_ID || "0", 10);
  if (adminId && ctx.from?.id !== adminId) return;

  const arg = (ctx.message?.text || "").replace(/^\/reconcile(?:@\w+)?\s*/i, "").trim();
  const monthTok = arg.toLowerCase().match(/\b([a-z]+|\d{1,2})\b/)?.[1];
  const yearTok  = arg.match(/\b(20\d{2})\b/)?.[1];
  let mo = null;
  if (monthTok) mo = /^\d+$/.test(monthTok) ? parseInt(monthTok, 10) : _MONTHS[monthTok];
  if (!mo || mo < 1 || mo > 12) {
    await ctx.reply("Usage: `/reconcile <month> [year] [@page …]` — e.g. `/reconcile june @goal`", { parse_mode: "Markdown" }).catch(() => {});
    return;
  }
  const yr = yearTok ? parseInt(yearTok, 10) : 2026;
  const wantPages = (arg.match(/@([\w.]+)/g) || []).map((h) => (pagesRegistry.resolveHandle(h.slice(1)) || h.slice(1)).toLowerCase());

  const SOURCE = ((process.env.TARGET_CHAT_ID || "").split(",")[0].trim()) || "-1001868750472";
  const monthStartMs = Date.UTC(yr, mo - 1, 1) - 2 * 86400000; // small back-buffer
  const norm = (s) => (s || "").trim().toLowerCase();
  const inMonth = (dk, msgDateSec) => {
    if (dk) { const m = dk.match(/(\d+)\/(\d+)\/(\d+)/); return m && +m[1] === mo && 2000 + (+m[3]) === yr; }
    const d = new Date((msgDateSec || 0) * 1000); return d.getMonth() + 1 === mo && d.getFullYear() === yr;
  };

  const statusMsg = await ctx.reply(`⏳ Reading Internal Network Ads history for ${_MONTH_NAMES[mo]} ${yr} (ground truth)…`).catch(() => null);
  const edit = async (t) => { if (statusMsg) await ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, undefined, t, { parse_mode: "Markdown" }).catch(() => {}); };

  // ── 1. Ground truth from the chat ────────────────────────────────────────
  let window;
  try {
    const userClient = require("../userClient");
    window = await userClient.getHistoryWindow(Number(SOURCE), monthStartMs, 8000);
  } catch (err) {
    await edit(`❌ Couldn't read chat history: ${err.message}`);
    return;
  }
  const { parseAdMessage } = require("../parser");
  const chat = new Map();     // page → Map(clientKey → {client, n})
  const bump = (map, page, client) => {
    if (!map.has(page)) map.set(page, new Map());
    const cm = map.get(page), k = norm(client);
    cm.set(k, { client, n: (cm.get(k)?.n || 0) + 1 });
  };
  let oldestSec = Infinity;
  for (const m of window) {
    if ((m.date || 0) < oldestSec) oldestSec = m.date || oldestSec;
    if (!m.text || m.kind) continue;
    if (/^\/[a-z]/i.test(m.text.trim())) continue; // skip bot commands
    let parsed; try { parsed = parseAdMessage(m.text, new Date((m.date || 0) * 1000)); } catch { parsed = null; }
    if (!parsed) continue;
    for (const it of (Array.isArray(parsed) ? parsed : [parsed])) {
      if (!it.client || !it.pageHandle) continue;
      if (!inMonth(it.datePosted && dateKeyOf(it.datePosted), m.date)) continue;
      bump(chat, norm(pagesRegistry.resolveHandle(it.pageHandle) || it.pageHandle), it.client);
    }
  }

  // ── 2. Master sheet counts ───────────────────────────────────────────────
  await edit(`📄 Parsed the chat. Reading the master sheet…`);
  const master = new Map();
  try {
    for (const r of await readMasterPlacements(MASTER_SHEET_ID, TAB_NAME)) {
      if (r.mo !== mo || r.yr !== yr) continue;
      bump(master, norm((r.page || "").replace(/^@/, "")), r.client);
    }
  } catch (err) { await edit(`❌ Couldn't read master sheet: ${err.message}`); return; }

  // ── 3. Cross-reference every flagged page against its own P/L sheet ───────
  // Find pages where chat ≠ master, then read the P/L for exactly those (plus
  // any explicitly named) — cheap (only flagged pages, not all ~100) and gives a
  // full three-way so each mismatch is diagnosable.
  const cnt = (map, page, ck) => map.get(page)?.get(ck)?.n || 0;
  const allPages = wantPages.length ? wantPages : [...new Set([...chat.keys(), ...master.keys()])];
  const flaggedPages = allPages.filter((page) => {
    const keys = new Set([...(chat.get(page)?.keys() || []), ...(master.get(page)?.keys() || [])]);
    for (const ck of keys) if (cnt(chat, page, ck) !== cnt(master, page, ck)) return true;
    return false;
  });
  const targetPages = wantPages.length ? wantPages : flaggedPages;

  const pl = new Map();
  const noSheet = new Set();
  if (targetPages.length) {
    await edit(`📄 Cross-referencing ${targetPages.length} page P/L sheet(s)…`);
    for (const page of targetPages) {
      const sid = pagesRegistry.getSheetId(pagesRegistry.resolveHandle(page) || page);
      if (!sid || PLACEHOLDER_PATTERN.test(sid)) { noSheet.add(page); continue; }
      try {
        for (const r of await readPagePlacements(sid, PAGE_TAB_NAME)) {
          if (r.mo !== mo || r.yr !== yr) continue;
          bump(pl, page, r.client);
        }
      } catch (err) { noSheet.add(page); console.error(`[reconcile] P/L read @${page}: ${err.message}`); }
    }
  }

  // ── 4. Report — three-way per flagged (client, page) ─────────────────────
  const lines = [`🔎 *Reconcile — ${_MONTH_NAMES[mo]} ${yr}* (chat = truth)`];
  const scannedBack = Number.isFinite(oldestSec) ? new Date(oldestSec * 1000).toISOString().slice(0, 10) : "?";
  lines.push(`_Scanned ${window.length} msgs back to ${scannedBack}. 3-way: chat / master / page P&L._`, ``);

  // Only two things actually need a human:
  //   🟥 real miss   — in the chat, in NEITHER sheet (chat≥1, master 0, P/L 0)
  //   🟧 sheets disagree — master ≠ P/L (internal inconsistency)
  // Everything else where master == P/L is chat-side noise (a re-post inflating
  // chat, or a chat-parse date landing outside the month) — the books are
  // internally consistent, so we suppress those with a count instead of listing
  // ~100 lines. `chat 0 · master 0` rows are manual P/L-only bookkeeping
  // (bonuses, designer fees, Undistributed Funds) — not ads, skipped.
  let mismatchPages = 0, totalFlags = 0, suppressed = 0, manualSkipped = 0;
  for (const page of targetPages.sort()) {
    const hasSheet = !noSheet.has(page);
    const clientKeys = new Set([...(chat.get(page)?.keys() || []), ...(master.get(page)?.keys() || []), ...(pl.get(page)?.keys() || [])]);
    const flags = [];
    for (const ck of clientKeys) {
      const c = cnt(chat, page, ck), ms = cnt(master, page, ck), p = cnt(pl, page, ck);
      const disp = chat.get(page)?.get(ck)?.client || master.get(page)?.get(ck)?.client || pl.get(page)?.get(ck)?.client || ck;
      if (c === 0 && ms === 0) { manualSkipped++; continue; }                    // manual P/L-only bookkeeping
      const realMiss      = c >= 1 && ms === 0 && (!hasSheet || p === 0);         // in chat, in neither sheet
      const sheetDisagree = hasSheet && ms !== p;                                 // the two sheets disagree
      if (realMiss)           flags.push(`   🟥 ${disp}: chat ${c} · master ${ms} · P/L ${hasSheet ? p : "—"} — MISSING`);
      else if (sheetDisagree) flags.push(`   🟧 ${disp}: chat ${c} · master ${ms} · P/L ${p} — sheets disagree`);
      else                    suppressed++;                                        // master==P/L, chat differs → re-post/date; books consistent
    }
    if (flags.length) {
      mismatchPages++; totalFlags += flags.length;
      lines.push(`*@${page}*${hasSheet ? "" : " _(P/L unreadable)_"}`, ...flags);
    }
  }
  if (totalFlags === 0) lines.push(`✅ No real misses or sheet disagreements across ${targetPages.length} flagged page(s).`);
  else lines.push(``, `⚠️ *${totalFlags}* to review across ${mismatchPages} page(s) — 🟥 real miss (recover) · 🟧 sheets disagree (reconcile).`);
  lines.push(`_Hid ${suppressed} chat-side line(s) where master = P/L (re-posts / date quirks — books consistent)${manualSkipped ? ` + ${manualSkipped} manual P/L-only entr${manualSkipped === 1 ? "y" : "ies"}` : ""}._`);

  // Telegram messages cap ~4096 chars; chunk if needed.
  const full = lines.join("\n");
  if (full.length <= 3900) { await edit(full); }
  else {
    await edit(lines.slice(0, 1).concat(`_(${totalFlags} mismatches — sending in parts)_`).join("\n"));
    let buf = [];
    const flush = async () => { if (buf.length) { await ctx.reply(buf.join("\n"), { parse_mode: "Markdown" }).catch(() => {}); buf = []; } };
    for (const ln of lines.slice(1)) { if (buf.join("\n").length + ln.length > 3900) await flush(); buf.push(ln); }
    await flush();
  }
}

/**
 * Reconcile DB ↔ per-page sheets. Finds ads that forwarded successfully but
 * have no tracked page_sheet_row, then VERIFIES each against the actual sheet
 * (by client + date) instead of trusting the NULL. Read-only.
 *
 * Returns { candidates, checked, present, missing:[{handle,client,date,price}],
 *           noSheet, sheetsRead, failedSheets }.
 *   present = row found in the sheet → fine, DB just lost track (/syncsheets
 *             intentionally skips these).
 *   missing = forwarded but NO matching row in the sheet → the genuine
 *             "sent but never sheeted" case.
 *
 * `onProgress(done, total)` is called periodically for live status edits.
 */
async function reconcileMissingSheetRows(onProgress) {
  const candidates = await adBriefs.findForwardedMissingPageRows({ limit: 2000 });

  // Group candidates by the resolved sheet so each sheet is read exactly once.
  const bySheet = new Map(); // sheetId → { handle, items:[{client,date,price,handle}] }
  let noSheet = 0;
  for (const row of candidates) {
    const canonical = pagesRegistry.resolveHandle(row.page_handle) || row.page_handle;
    const sheetId   = pagesRegistry.getSheetId(canonical);
    if (!sheetId || PLACEHOLDER_PATTERN.test(sheetId)) { noSheet++; continue; }
    const date = row.brief?.date_posted || null;
    const client = row.brief?.client || null;
    if (!client || !date) { noSheet++; continue; }   // can't match without both
    if (!bySheet.has(sheetId)) bySheet.set(sheetId, { handle: canonical, items: [] });
    bySheet.get(sheetId).items.push({
      client, date, handle: canonical, price: row.page_price,
    });
  }

  let present = 0, checked = 0, sheetsRead = 0, failedSheets = 0;
  const missing = [];
  const sheetIds = [...bySheet.keys()];
  for (let s = 0; s < sheetIds.length; s++) {
    const sheetId = sheetIds[s];
    const { items } = bySheet.get(sheetId);
    let keys;
    try {
      keys = await getClientDateKeys(sheetId, PAGE_TAB_NAME);
      sheetsRead++;
    } catch (err) {
      failedSheets++;
      console.error(`[adHandler] /audit reconcile read failed for sheet ${sheetId}: ${err.message}`);
      if (onProgress) onProgress(s + 1, sheetIds.length);
      continue; // can't verify this sheet — don't guess "missing"
    }
    for (const it of items) {
      checked++;
      const dk = dateKeyOf(it.date);
      const key = `${(it.client || "").trim().toLowerCase()}|${dk}`;
      if (dk && keys.has(key)) present++;
      else missing.push(it);
    }
    if (onProgress) onProgress(s + 1, sheetIds.length);
  }

  return { candidates: candidates.length, checked, present, missing, noSheet, sheetsRead, failedSheets };
}

/**
 * /auditmissing — reconcile DB ↔ sheets and report ads that forwarded but have
 * no matching per-page sheet row (the "sent but never sheeted" cases). Removed
 * ads are excluded automatically (a takedown deletes the ad_brief_pages row).
 * Read-only — reports only, writes nothing.
 */
async function handleAuditMissingCommand(ctx) {
  const adminId = parseInt(process.env.WIZARD_ADMIN_USER_ID || "0", 10);
  if (adminId && ctx.from?.id !== adminId) return;

  const statusMsg = await ctx.reply("⏳ Reconciling DB ↔ per-page sheets…").catch(() => null);
  const editStatus = async (t) => {
    if (!statusMsg) return;
    try { await ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, undefined, t, { parse_mode: "Markdown" }); }
    catch (err) { if (!/not modified/i.test(err.message || "")) console.error(`[adHandler] /auditmissing editStatus: ${err.message}`); }
  };

  let lastEdit = Date.now();
  const res = await reconcileMissingSheetRows((done, total) => {
    if (Date.now() - lastEdit > 4000) {
      editStatus(`🔍 Verifying sheets… ${done}/${total}`).catch(() => {});
      lastEdit = Date.now();
    }
  });

  const lines = [
    `📋 *Sent-but-not-sheeted audit*`,
    ``,
    `Forwarded w/ untracked row: *${res.candidates}*`,
    `Verified against sheets: *${res.checked}* (${res.sheetsRead} sheets)`,
    `✅ Found in sheet (just untracked): *${res.present}*`,
    `🟥 Genuinely missing: *${res.missing.length}*`,
  ];
  if (res.noSheet) lines.push(`⚪ Skipped (no page sheet / no date): ${res.noSheet}`);
  if (res.failedSheets) lines.push(`⚠️ Sheets unreadable (not judged): ${res.failedSheets}`);
  if (res.missing.length) {
    lines.push(``, `*Missing rows — verify, then /replay or /syncsheets:*`);
    res.missing.slice(0, 25).forEach((m) => {
      lines.push(`• @${m.handle} — ${m.client} (${dateKeyOf(m.date) || m.date})${m.price ? ` $${m.price}` : ""}`);
    });
    if (res.missing.length > 25) lines.push(`…and ${res.missing.length - 25} more (see logs)`);
    console.log(`[adHandler] /auditmissing full list:`, JSON.stringify(res.missing));
  } else {
    lines.push(``, `✅ Every forwarded ad has a row in its page sheet.`);
  }
  await editStatus(lines.join("\n"));
  return res;
}

/**
 * /audit — full sweep: runs all four sheet audits + the DB↔sheet
 * reconciliation, each posting its own report. Heavy (reads every sheet
 * several times) — for a quick single check, run the specific command.
 */
async function handleAuditCommand(ctx) {
  const adminId = parseInt(process.env.WIZARD_ADMIN_USER_ID || "0", 10);
  if (adminId && ctx.from?.id !== adminId) return;

  await ctx.reply(
    "🔎 *Full audit* — running all checks. This reads every sheet a few times, so give it a minute.\n" +
    "_(For a quick single check: /auditdupes, /auditcols, /auditdates, /auditnif, /auditmissing)_",
    { parse_mode: "Markdown" },
  ).catch(() => {});

  // Sequential so the Sheets rate-limiter isn't slammed and reports arrive in order.
  await handleAuditDupesCommand(ctx).catch((e) => console.error(`[adHandler] /audit dupes: ${e.message}`));
  await handleAuditColsCommand(ctx).catch((e) => console.error(`[adHandler] /audit cols: ${e.message}`));
  await handleAuditDatesCommand(ctx).catch((e) => console.error(`[adHandler] /audit dates: ${e.message}`));
  await handleAuditNifCommand(ctx).catch((e) => console.error(`[adHandler] /audit nif: ${e.message}`));
  await handleAuditMissingCommand(ctx).catch((e) => console.error(`[adHandler] /audit missing: ${e.message}`));

  await ctx.reply("✅ Full audit complete.").catch(() => {});
}

/**
 * /auditnif — read-only audit. Scans every enabled per-page sheet's Post
 * Duration column (F) for cells containing "NIF" (legacy rows where the old
 * parser dumped a NIF into the duration column). Reports counts + the
 * offending page/row/value. Makes NO edits.
 */
async function handleAuditNifCommand(ctx) {
  const adminId = parseInt(process.env.WIZARD_ADMIN_USER_ID || "0", 10);
  if (adminId && ctx.from?.id !== adminId) return;

  const allPages = pagesRegistry.listAllSync ? pagesRegistry.listAllSync() : [];
  const targets = allPages.filter((p) => p.sheet_id && !PLACEHOLDER_PATTERN.test(p.sheet_id));
  if (targets.length === 0) { await ctx.reply("⚠️ No per-page sheets to audit.").catch(() => {}); return; }

  const statusMsg = await ctx.reply(`⏳ Scanning ${targets.length} per-page sheet(s) for NIF-in-Duration…`).catch(() => null);
  const editStatus = async (t) => {
    if (!statusMsg) return;
    try { await ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, undefined, t, { parse_mode: "Markdown" }); }
    catch (err) { if (!/not modified/i.test(err.message || "")) console.error(`[adHandler] /auditnif editStatus: ${err.message}`); }
  };

  const NIF_RE = /\bnif\b/i;
  const found = []; // { handle, row, value }
  let processed = 0, scanned = 0, failed = 0, lastEdit = Date.now();

  for (const page of targets) {
    try {
      const hits = await findRowsInColumn(page.sheet_id, PAGE_TAB_NAME, "F", NIF_RE);
      scanned++;
      for (const h of hits) found.push({ handle: page.handle, row: h.row, value: h.value });
    } catch (err) {
      failed++;
      console.error(`[adHandler] /auditnif @${page.handle}: ${err.message}`);
    }
    processed++;
    if (Date.now() - lastEdit > 5000) {
      editStatus(`🔎 *NIF audit*\n${processed}/${targets.length} scanned · ${found.length} hit(s)${failed ? ` · ${failed} failed` : ""}`).catch(() => {});
      lastEdit = Date.now();
    }
  }

  const lines = [
    `🔎 *NIF-in-Duration audit done*`,
    "",
    `Scanned: ${scanned}/${targets.length} per-page sheets${failed ? ` · ${failed} failed` : ""}`,
    `Found: *${found.length}* row(s) with NIF in Post Duration`,
  ];
  if (found.length > 0) {
    lines.push("", "*Offending rows:*");
    found.slice(0, 25).forEach((f) => lines.push(`• @${f.handle} row ${f.row}: \`${f.value.slice(0, 40)}\``));
    if (found.length > 25) lines.push(`…and ${found.length - 25} more (see logs)`);
    console.log(`[adHandler] /auditnif full list:`, JSON.stringify(found));
    lines.push("", "_Reply `/fixnif` to blank these (not built yet — tell me to add it)._");
  } else {
    lines.push("", "✅ Clean — no NIF values in any Post Duration column.");
  }
  if (statusMsg) await editStatus(lines.join("\n"));
  else await ctx.reply(lines.join("\n"), { parse_mode: "Markdown" }).catch(() => {});
}

/**
 * /auditdupes [month …] — read-only audit. Scans every enabled per-page
 * sheet for DUPLICATE ad entries: rows sharing the same client + date +
 * price (price > $0) within the target months. Defaults to April + May
 * (this year). Reports per-page; makes NO edits.
 */
async function handleAuditDupesCommand(ctx) {
  const adminId = parseInt(process.env.WIZARD_ADMIN_USER_ID || "0", 10);
  if (adminId && ctx.from?.id !== adminId) return;

  const cmdText = (ctx.message?.text || "").trim();
  // "verify" → cross-check each candidate group against the source of truth
  // (distinct Telegram messages in the DB) so legit repeats aren't flagged.
  const verify = /\bverify\b/i.test(cmdText);
  const monthArgs = (cmdText.match(/\b(1[0-2]|[1-9])\b/g) || []).map(Number);
  const months = monthArgs.length > 0 ? monthArgs : [4, 5]; // default Apr+May
  const monthNames = months.map((m) => ["", "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][m]).join(" + ");

  const allPages = pagesRegistry.listAllSync ? pagesRegistry.listAllSync() : [];
  const targets = allPages.filter((p) => p.sheet_id && !PLACEHOLDER_PATTERN.test(p.sheet_id));
  if (targets.length === 0) { await ctx.reply("⚠️ No per-page sheets to audit.").catch(() => {}); return; }

  const statusMsg = await ctx.reply(`⏳ Scanning ${targets.length} sheet(s) for duplicate >$0 entries in ${monthNames}…`).catch(() => null);
  const editStatus = async (t) => {
    if (!statusMsg) return;
    try { await ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, undefined, t, { parse_mode: "Markdown" }); }
    catch (err) { if (!/not modified/i.test(err.message || "")) console.error(`[adHandler] /auditdupes editStatus: ${err.message}`); }
  };

  const pagesWithDupes = []; // { handle, dupes:[{client,date,price,count,rows}] }
  let processed = 0, scanned = 0, failed = 0, totalDupeGroups = 0, lastEdit = Date.now();

  for (const page of targets) {
    try {
      const dupes = await findDuplicateRows(page.sheet_id, PAGE_TAB_NAME, { months, year: 2026, minPrice: 0 });
      scanned++;
      if (dupes.length > 0) {
        pagesWithDupes.push({ handle: page.handle, dupes });
        totalDupeGroups += dupes.length;
      }
    } catch (err) {
      failed++;
      console.error(`[adHandler] /auditdupes @${page.handle}: ${err.message}`);
    }
    processed++;
    if (Date.now() - lastEdit > 5000) {
      editStatus(`🔎 *Duplicate audit (${monthNames})*\n${processed}/${targets.length} scanned · ${totalDupeGroups} dup group(s) on ${pagesWithDupes.length} page(s)${failed ? ` · ${failed} failed` : ""}`).catch(() => {});
      lastEdit = Date.now();
    }
  }

  // ── verify: cross-check every candidate group against the source of truth ──
  // (distinct Telegram messages in the DB for that page+client+date). More
  // sheet rows than distinct real posts = TRUE duplicates; equal = legit
  // repeats (e.g. LLM/DCW 4/23 ×2 = two different briefs); zero DB records =
  // pre-tracking, can't verify here (check the chat). Fail-soft per group.
  if (verify && pagesWithDupes.length > 0) {
    const dnorm = (s) => { const m = String(s || "").match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})/); return m ? `${+m[1]}/${+m[2]}/${(+m[3]) % 100}` : null; };
    const realDupes = [], legit = [], unverifiable = [];
    let vproc = 0;
    for (const pg of pagesWithDupes) {
      for (const d of pg.dupes) {
        let briefs = [];
        try { briefs = await adBriefs.getBriefsForPageClient(pg.handle, d.client); } catch (_) {}
        const key  = dnorm(d.date);
        const msgs = new Set(briefs.filter((b) => dnorm(b.date_posted) === key).map((b) => b.telegram_message_id));
        const real = msgs.size;
        if (real === 0)            unverifiable.push({ handle: pg.handle, client: d.client, date: d.date, count: d.count, rows: d.rows });
        else if (real >= d.count)  legit.push({ handle: pg.handle, client: d.client, date: d.date, real, count: d.count });
        else                       realDupes.push({ handle: pg.handle, client: d.client, date: d.date, price: d.price, sheetCount: d.count, real, excess: d.count - real, rows: d.rows });
      }
      vproc++;
      if (Date.now() - lastEdit > 5000) { editStatus(`🔬 Verifying vs chat — ${vproc}/${pagesWithDupes.length} page(s)…`).catch(() => {}); lastEdit = Date.now(); }
    }
    const vlines = [
      `🔬 *Source-of-truth dupe audit* (${monthNames})`,
      "",
      `Candidate groups: ${totalDupeGroups} on ${pagesWithDupes.length} page(s)`,
      `🗑️ True dupes: *${realDupes.length}* · ✅ Legit repeats: *${legit.length}* · ❓ Unverifiable: *${unverifiable.length}*`,
    ];
    if (realDupes.length) {
      vlines.push("", "*🗑️ TRUE DUPLICATES — delete the excess:*");
      let n = 0;
      for (const r of realDupes) { if (n++ >= 20) { vlines.push("…more in logs"); break; } vlines.push(`• @${r.handle}: ${r.client} · ${r.date} · $${r.price} — sheet ×${r.sheetCount}, real ${r.real} → delete ${r.excess} (rows ${r.rows.join(", ")})`); }
    }
    if (unverifiable.length) {
      vlines.push("", "*❓ PRE-TRACKING — no DB record, check the chat:*");
      let n = 0;
      for (const u of unverifiable) { if (n++ >= 12) { vlines.push("…more in logs"); break; } vlines.push(`• @${u.handle}: ${u.client} · ${u.date} ×${u.count} (rows ${u.rows.join(", ")})`); }
    }
    if (legit.length) vlines.push("", `*✅ Legit repeats (left alone):* ${legit.length} group(s)`);
    console.log(`[adHandler] /auditdupes verify:`, JSON.stringify({ realDupes, legit, unverifiable }));
    if (statusMsg) await editStatus(vlines.join("\n"));
    else await ctx.reply(vlines.join("\n"), { parse_mode: "Markdown" }).catch(() => {});
    return;
  }

  const lines = [
    `🔎 *Duplicate-entry audit done* (${monthNames}, >$0)`,
    "",
    `Scanned: ${scanned}/${targets.length} sheets${failed ? ` · ${failed} failed` : ""}`,
    `Found: *${totalDupeGroups}* duplicate group(s) across *${pagesWithDupes.length}* page(s)`,
    verify ? "\n_(verify: no candidate groups to check)_" : null,
  ].filter(Boolean);
  if (pagesWithDupes.length > 0) {
    lines.push("");
    let shown = 0;
    for (const pg of pagesWithDupes) {
      if (shown >= 25) { lines.push(`…and more (full list in logs)`); break; }
      lines.push(`*@${pg.handle}*`);
      for (const d of pg.dupes) {
        if (shown >= 25) break;
        lines.push(`• ${d.client} · ${d.date} · $${d.price} ×${d.count} (rows ${d.rows.join(", ")})`);
        shown++;
      }
    }
    console.log(`[adHandler] /auditdupes full result:`, JSON.stringify(pagesWithDupes));
  } else {
    lines.push("", "✅ No duplicate >$0 entries found.");
  }
  if (statusMsg) await editStatus(lines.join("\n"));
  else await ctx.reply(lines.join("\n"), { parse_mode: "Markdown" }).catch(() => {});
}

/**
 * /fixundistributed [go] [@handle …] — repair the dateless "Undistributed
 * Funds Allocation" revenue row. It arrived with no Date Posted, so /syncsheets
 * stamped it ~today and it drifted toward the bottom of each page sheet. This
 * pins it to 6/24/22 (well before any real ad) on every per-page sheet that
 * has it, then re-sorts so it floats to the top.
 *
 *   /fixundistributed            → DRY RUN: list every page + current date, no writes
 *   /fixundistributed go         → apply on all pages (set date 6/24/22 + re-sort)
 *   /fixundistributed go @moist  → apply on just the named page(s)
 *
 * Matches column A on /funds\s+allocation/i so spelling/typo variants still hit.
 */
async function handleFixUndistributedCommand(ctx) {
  const adminId = parseInt(process.env.WIZARD_ADMIN_USER_ID || "0", 10);
  if (adminId && ctx.from?.id !== adminId) return;

  const cmdText = (ctx.message?.text || "").trim();
  const apply   = /\bgo\b/i.test(cmdText);
  const wantedHandles = (cmdText.match(/@([\w.]+)/g) || []).map((h) => h.slice(1).toLowerCase());

  const CLIENT_RE   = /funds\s+allocation/i;
  // 6/24/22 in the sheet's comma-free "Ddd M/D/YY" convention (e.g. "Fri
  // 6/24/22"), noon-UTC pinned so AZ projection can't slip the day. Built
  // without formatSheetDate because that emits a comma ("Fri, 6/24/22") which
  // would look inconsistent next to the existing "Thu 6/11/26" rows. (Sort
  // ignores the text anyway — it keys off a numeric scratch column.)
  const _t = new Date(Date.UTC(2022, 5, 24, 12, 0, 0));
  const TARGET_DATE =
    _t.toLocaleDateString("en-US", { timeZone: "America/Phoenix", weekday: "short" }) + " " +
    _t.toLocaleDateString("en-US", { timeZone: "America/Phoenix", month: "numeric", day: "numeric", year: "2-digit" });

  const allPages = pagesRegistry.listAllSync ? pagesRegistry.listAllSync() : [];
  let targets = allPages.filter((p) => p.sheet_id && !PLACEHOLDER_PATTERN.test(p.sheet_id));
  if (wantedHandles.length > 0) {
    const want = new Set(wantedHandles.map((h) => pagesRegistry.resolveHandle(h) || h));
    targets = targets.filter((p) => want.has(p.handle));
  }
  if (targets.length === 0) { await ctx.reply("⚠️ No matching per-page sheets.").catch(() => {}); return; }

  const mode = apply ? "Applying" : "DRY RUN — previewing";
  const statusMsg = await ctx.reply(`⏳ ${mode}: scanning ${targets.length} sheet(s) for "Funds Allocation" → ${TARGET_DATE}…`).catch(() => null);
  const editStatus = async (t) => {
    if (!statusMsg) return;
    try { await ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, undefined, t, { parse_mode: "Markdown" }); }
    catch (err) { if (!/not modified/i.test(err.message || "")) console.error(`[adHandler] /fixundistributed editStatus: ${err.message}`); }
  };

  const hits = [];           // { handle, count, oldDates:[] }
  let processed = 0, failed = 0, totalRows = 0, sorted = 0, lastEdit = Date.now();

  for (const page of targets) {
    try {
      const res = await repinDateByClient(page.sheet_id, PAGE_TAB_NAME, CLIENT_RE, TARGET_DATE, { dryRun: !apply });
      if (res.count > 0) {
        hits.push({ handle: page.handle, count: res.count, oldDates: res.rows.map((r) => r.oldDate || "(blank)") });
        totalRows += res.count;
        if (apply) {
          await sortSheetByDate(page.sheet_id, PAGE_TAB_NAME).then(() => { sorted++; })
            .catch((e) => console.error(`[adHandler] /fixundistributed sort @${page.handle}: ${e.message}`));
        }
      }
    } catch (err) {
      failed++;
      console.error(`[adHandler] /fixundistributed @${page.handle}: ${err.message}`);
    }
    processed++;
    if (Date.now() - lastEdit > 5000) {
      editStatus(`🛠️ ${mode} — ${processed}/${targets.length}\n${hits.length} page(s), ${totalRows} row(s)${failed ? ` · ${failed} failed` : ""}`).catch(() => {});
      lastEdit = Date.now();
    }
  }

  const lines = [
    apply ? `🩹 *Undistributed Funds fixed* → ${TARGET_DATE}` : `🔎 *DRY RUN — Undistributed Funds* (would set → ${TARGET_DATE})`,
    "",
    `Scanned: ${processed}/${targets.length} sheets${failed ? ` · ${failed} failed` : ""}`,
    `${apply ? "Fixed" : "Found"}: *${totalRows}* row(s) on *${hits.length}* page(s)${apply ? ` · re-sorted ${sorted}` : ""}`,
  ];
  if (hits.length) {
    lines.push("");
    let shown = 0;
    for (const h of hits) {
      if (shown >= 30) { lines.push("…and more (see logs)"); break; }
      lines.push(`• @${h.handle}${h.count > 1 ? ` ×${h.count} ⚠️` : ""} — was: ${h.oldDates.join(", ")}`);
      shown++;
    }
    if (hits.some((h) => h.count > 1)) lines.push("", "⚠️ pages marked ×N have multiple matching rows — likely dupes, review after.");
    console.log(`[adHandler] /fixundistributed ${apply ? "APPLIED" : "dryrun"}:`, JSON.stringify(hits));
  } else {
    lines.push("", "✅ No 'Funds Allocation' rows found.");
  }
  if (!apply && hits.length) lines.push("", "▶️ Run `/fixundistributed go` to apply (+ re-sort). Note: rows with malformed dates (e.g. `10/20//22`) will sort to the bottom — fix those first.");

  if (statusMsg) await editStatus(lines.join("\n"));
  else await ctx.reply(lines.join("\n"), { parse_mode: "Markdown" }).catch(() => {});
}

/**
 * /fixdropdowns [go] [@handle …] — snap the dropdown columns (B Ad Type,
 * E Post Type, F Post Duration) to each sheet's ACTUAL data-validation options
 * so there are no red "invalid" flags. e.g. the bot's "30 Days" → the
 * dropdown's "30 days". Reads each column's real option list and matches
 * case-insensitively (+ light wording normalization), then writes the exact
 * option text. Genuinely-unknown values are left untouched and reported.
 *
 *   /fixdropdowns            → DRY RUN: list what would change, no writes
 *   /fixdropdowns go         → apply on all pages
 *   /fixdropdowns go @moist  → apply on just the named page(s)
 */
async function handleFixDropdownsCommand(ctx) {
  const adminId = parseInt(process.env.WIZARD_ADMIN_USER_ID || "0", 10);
  if (adminId && ctx.from?.id !== adminId) return;

  const cmdText = (ctx.message?.text || "").trim();
  const apply   = /\bgo\b/i.test(cmdText);
  const wantedHandles = (cmdText.match(/@([\w.]+)/g) || []).map((h) => h.slice(1).toLowerCase());

  // Per-page schema: B = Ad Type, E = Post Type, F = Post Duration.
  const COLS = [["B", "Ad Type"], ["E", "Post Type"], ["F", "Post Duration"]];

  const allPages = pagesRegistry.listAllSync ? pagesRegistry.listAllSync() : [];
  let targets = allPages.filter((p) => p.sheet_id && !PLACEHOLDER_PATTERN.test(p.sheet_id));
  if (wantedHandles.length > 0) {
    const want = new Set(wantedHandles.map((h) => pagesRegistry.resolveHandle(h) || h));
    targets = targets.filter((p) => want.has(p.handle));
  }
  if (targets.length === 0) { await ctx.reply("⚠️ No matching per-page sheets.").catch(() => {}); return; }

  const mode = apply ? "Applying" : "DRY RUN — previewing";
  const statusMsg = await ctx.reply(`⏳ ${mode}: snapping dropdowns on ${targets.length} sheet(s)…`).catch(() => null);
  const editStatus = async (t) => {
    if (!statusMsg) return;
    try { await ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, undefined, t, { parse_mode: "Markdown" }); }
    catch (err) { if (!/not modified/i.test(err.message || "")) console.error(`[adHandler] /fixdropdowns editStatus: ${err.message}`); }
  };

  const perPage = [];            // { handle, fixed, unmatched:[{col,value,row}] }
  let processed = 0, failed = 0, totalFixed = 0, totalUnmatched = 0, lastEdit = Date.now();

  for (const page of targets) {
    let pageFixed = 0; const pageUnmatched = [];
    try {
      for (const [col, label] of COLS) {
        const res = await fixDropdownColumn(page.sheet_id, PAGE_TAB_NAME, col, { dryRun: !apply });
        if (res.options == null) continue; // no dropdown on this column for this sheet
        pageFixed += res.changes.length;
        for (const u of res.unmatched) pageUnmatched.push({ col: label, value: u.value, row: u.row });
      }
      if (pageFixed > 0 || pageUnmatched.length > 0) {
        perPage.push({ handle: page.handle, fixed: pageFixed, unmatched: pageUnmatched });
        totalFixed += pageFixed; totalUnmatched += pageUnmatched.length;
      }
    } catch (err) {
      failed++;
      console.error(`[adHandler] /fixdropdowns @${page.handle}: ${err.message}`);
    }
    processed++;
    if (Date.now() - lastEdit > 5000) {
      editStatus(`🛠️ ${mode} — ${processed}/${targets.length}\n${apply ? "Fixed" : "Would fix"} ${totalFixed} cell(s) · ${totalUnmatched} unmatched${failed ? ` · ${failed} failed` : ""}`).catch(() => {});
      lastEdit = Date.now();
    }
  }

  const lines = [
    apply ? `🩹 *Dropdowns snapped to valid options*` : `🔎 *DRY RUN — dropdown snap*`,
    "",
    `Scanned: ${processed}/${targets.length} sheets${failed ? ` · ${failed} failed` : ""}`,
    `${apply ? "Fixed" : "Would fix"}: *${totalFixed}* cell(s) on *${perPage.filter((p) => p.fixed).length}* page(s)`,
    totalUnmatched > 0 ? `⚠️ Unmatched (no dropdown option): *${totalUnmatched}*` : null,
  ].filter(Boolean);
  if (perPage.length) {
    lines.push("");
    let shown = 0;
    for (const p of perPage) {
      if (shown >= 25) { lines.push("…more in logs"); break; }
      const bits = [];
      if (p.fixed) bits.push(`${p.fixed} fixed`);
      if (p.unmatched.length) bits.push(`${p.unmatched.length} unmatched`);
      lines.push(`• @${p.handle}: ${bits.join(", ")}`);
      for (const u of p.unmatched.slice(0, 3)) lines.push(`    ⚠️ ${u.col} row ${u.row}: "${u.value}"`);
      shown++;
    }
    console.log(`[adHandler] /fixdropdowns ${apply ? "APPLIED" : "dryrun"}:`, JSON.stringify(perPage));
  } else {
    lines.push("", "✅ Everything already matches the dropdowns.");
  }
  if (!apply && totalFixed > 0) lines.push("", "▶️ Run `/fixdropdowns go` to apply.");

  if (statusMsg) await editStatus(lines.join("\n"));
  else await ctx.reply(lines.join("\n"), { parse_mode: "Markdown" }).catch(() => {});
}

/**
 * /auditcols — read-only audit. Checks every enabled per-page sheet's header
 * row against the standard layout the bot writes to:
 *   A Client · B Ad Type · C Bulk# · D Date · E Post Type · F Post Duration ·
 *   G Ad Price · H Notes
 * Flags any sheet where the key headers (esp. Ad Price + Post Type) aren't in
 * their expected columns — i.e. shifted by an extra column, which makes the
 * bot's positional writes land in the wrong column (@bestofhumors case).
 */
async function handleAuditColsCommand(ctx) {
  const adminId = parseInt(process.env.WIZARD_ADMIN_USER_ID || "0", 10);
  if (adminId && ctx.from?.id !== adminId) return;

  const allPages = pagesRegistry.listAllSync ? pagesRegistry.listAllSync() : [];
  const targets = allPages.filter((p) => p.sheet_id && !PLACEHOLDER_PATTERN.test(p.sheet_id));
  if (targets.length === 0) { await ctx.reply("⚠️ No per-page sheets to audit.").catch(() => {}); return; }

  const statusMsg = await ctx.reply(`⏳ Checking column layout on ${targets.length} per-page sheet(s)…`).catch(() => null);
  const editStatus = async (t) => {
    if (!statusMsg) return;
    try { await ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, undefined, t, { parse_mode: "Markdown" }); }
    catch (err) { if (!/not modified/i.test(err.message || "")) console.error(`[adHandler] /auditcols editStatus: ${err.message}`); }
  };

  // Expected header → 0-indexed column. We anchor on the columns whose
  // misplacement actually corrupts data (Price, Post Type, Duration).
  const colLetter = (i) => String.fromCharCode(65 + i);
  const ANCHORS = [
    { name: "Ad Price",      idx: 6, re: /\bad\s*price\b|^price$/i },
    { name: "Post Type",     idx: 4, re: /\bpost\s*type\b/i },
    { name: "Post Duration", idx: 5, re: /\bpost\s*duration\b|\bduration\b/i },
  ];

  const misaligned = []; // { handle, problems:[...], header:[...] }
  let processed = 0, checked = 0, failed = 0, lastEdit = Date.now();

  for (const page of targets) {
    try {
      const header = await getHeaderRow(page.sheet_id, PAGE_TAB_NAME);
      checked++;
      const problems = [];
      for (const a of ANCHORS) {
        const atExpected = a.re.test((header[a.idx] || "").trim());
        if (!atExpected) {
          // find where it actually is
          const actualIdx = header.findIndex((h) => a.re.test((h || "").trim()));
          problems.push(`${a.name} expected ${colLetter(a.idx)}, ` +
            (actualIdx >= 0 ? `found in ${colLetter(actualIdx)}` : "not found"));
        }
      }
      if (problems.length > 0) misaligned.push({ handle: page.handle, problems, header });
    } catch (err) {
      failed++;
      console.error(`[adHandler] /auditcols @${page.handle}: ${err.message}`);
    }
    processed++;
    if (Date.now() - lastEdit > 5000) {
      editStatus(`🧮 *Column-layout audit*\n${processed}/${targets.length} checked · ${misaligned.length} misaligned${failed ? ` · ${failed} failed` : ""}`).catch(() => {});
      lastEdit = Date.now();
    }
  }

  const lines = [
    `🧮 *Column-layout audit done*`,
    "",
    `Checked: ${checked}/${targets.length} sheets${failed ? ` · ${failed} failed` : ""}`,
    `Misaligned: *${misaligned.length}*`,
  ];
  if (misaligned.length > 0) {
    lines.push("", "*Sheets needing a column fix:*");
    misaligned.slice(0, 30).forEach((m) => {
      lines.push(`• *@${m.handle}* — ${m.problems.join("; ")}`);
    });
    if (misaligned.length > 30) lines.push(`…and ${misaligned.length - 30} more (see logs)`);
    console.log(`[adHandler] /auditcols full result:`, JSON.stringify(misaligned.map((m) => ({ handle: m.handle, problems: m.problems, header: m.header }))));
  } else {
    lines.push("", "✅ All per-page sheets match the standard layout.");
  }
  if (statusMsg) await editStatus(lines.join("\n"));
  else await ctx.reply(lines.join("\n"), { parse_mode: "Markdown" }).catch(() => {});
}

/**
 * /auditdates — read-only audit. Scans every enabled per-page sheet's Date
 * Posted column for out-of-range values: future year, >45 days ahead, or
 * before 2025 — i.e. typo'd dates like "Fri 2/26/27" sitting among 2026 rows.
 * Reports page/row/client/date. Makes NO edits.
 */
async function handleAuditDatesCommand(ctx) {
  const adminId = parseInt(process.env.WIZARD_ADMIN_USER_ID || "0", 10);
  if (adminId && ctx.from?.id !== adminId) return;

  const allPages = pagesRegistry.listAllSync ? pagesRegistry.listAllSync() : [];
  const targets = allPages.filter((p) => p.sheet_id && !PLACEHOLDER_PATTERN.test(p.sheet_id));
  if (targets.length === 0) { await ctx.reply("⚠️ No per-page sheets to audit.").catch(() => {}); return; }

  const statusMsg = await ctx.reply(`⏳ Scanning ${targets.length} sheet(s) for out-of-range dates…`).catch(() => null);
  const editStatus = async (t) => {
    if (!statusMsg) return;
    try { await ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, undefined, t, { parse_mode: "Markdown" }); }
    catch (err) { if (!/not modified/i.test(err.message || "")) console.error(`[adHandler] /auditdates editStatus: ${err.message}`); }
  };

  const pagesWithBad = []; // { handle, bad:[{row,client,date}] }
  let processed = 0, scanned = 0, failed = 0, totalBad = 0, lastEdit = Date.now();

  for (const page of targets) {
    try {
      const bad = await findOutlierDates(page.sheet_id, PAGE_TAB_NAME, { futureDays: 45, floorYear: 2025 });
      scanned++;
      if (bad.length > 0) { pagesWithBad.push({ handle: page.handle, bad }); totalBad += bad.length; }
    } catch (err) {
      failed++;
      console.error(`[adHandler] /auditdates @${page.handle}: ${err.message}`);
    }
    processed++;
    if (Date.now() - lastEdit > 5000) {
      editStatus(`📅 *Date audit*\n${processed}/${targets.length} scanned · ${totalBad} bad date(s) on ${pagesWithBad.length} page(s)${failed ? ` · ${failed} failed` : ""}`).catch(() => {});
      lastEdit = Date.now();
    }
  }

  const lines = [
    `📅 *Out-of-range date audit done*`,
    "",
    `Scanned: ${scanned}/${targets.length} sheets${failed ? ` · ${failed} failed` : ""}`,
    `Found: *${totalBad}* suspicious date(s) on *${pagesWithBad.length}* page(s)`,
  ];
  if (pagesWithBad.length > 0) {
    lines.push("", "*Bad dates (likely typos):*");
    let shown = 0;
    for (const pg of pagesWithBad) {
      if (shown >= 30) { lines.push("…more in logs"); break; }
      for (const b of pg.bad) {
        if (shown >= 30) break;
        lines.push(`• *@${pg.handle}* row ${b.row}: ${b.client} → \`${b.date}\``);
        shown++;
      }
    }
    console.log(`[adHandler] /auditdates full result:`, JSON.stringify(pagesWithBad));
  } else {
    lines.push("", "✅ No out-of-range dates — all within the operating window.");
  }
  if (statusMsg) await editStatus(lines.join("\n"));
  else await ctx.reply(lines.join("\n"), { parse_mode: "Markdown" }).catch(() => {});
}

async function handleAdMessage(ctx) {
  try {
    const text = ctx.message?.text || ctx.message?.caption;

    // ── /chatid — reply with THIS chat's numeric ID ────────────────────────────
    // Setup helper: add bm_tracking_bot to any IG Ads group and run /chatid to
    // get the exact ID to paste into the page registry. Works in any chat the
    // bot is in (placed BEFORE the TARGET_CHAT_IDS gate). Ungated — it only
    // reveals the chat's own ID, which is exactly what's needed during setup.
    if (text && /^\/chatid\b/i.test(text.trim())) {
      const c = ctx.chat || {};
      const lines = [
        `🆔 *Chat ID*`,
        `\`${c.id}\``,
        ``,
        `*Title:* ${c.title || (c.type === "private" ? "(private chat)" : "—")}`,
        `*Type:* ${c.type}`,
      ];
      if (c.type === "group") {
        lines.push(``, `⚠️ _Basic group — this ID changes if it's ever upgraded to a supergroup._`);
      }
      await ctx.reply(lines.join("\n"), { parse_mode: "Markdown" })
        .catch(() => ctx.reply(`Chat ID: ${c.id}`).catch(() => {}));
      return;
    }

    // ── /replay — re-run forwarding for a previously-processed brief ───────────
    // Runs BEFORE the TARGET_CHAT_IDS gate so it can be invoked from any
    // chat the bot is in (e.g. Monetization Team + AI). Admin-only via
    // WIZARD_ADMIN_USER_ID check inside the handler.
    //
    // Two usage modes:
    //   • Reply mode — reply to a brief in any chat; "/replay [@handles…]"
    //   • Search mode — type "/replay <campaign name> @handle [@handle…]"
    //                   from anywhere. The bot searches its in-memory
    //                   buffers (TARGET_CHAT_IDS) for the brief by name.
    if (text && /^\/replay\b/i.test(text.trim())) {
      return await handleReplayCommand(ctx);
    }

    // /catchup [hours] — find + replay briefs the bot missed during a downtime
    // window (Telegram drops queued updates on restart, so they exist only in
    // chat history). Reads history via the user account, lists each missed
    // brief with Forward/Skip buttons. Sheet-safe: dedupes vs ad_briefs.
    if (text && /^\/catchup\b/i.test(text.trim())) {
      const { handleCatchupCommand } = require("./catchupHandler");
      return await handleCatchupCommand(ctx);
    }

    // /fixname <msgId> <name> — override a mislabeled brief's client name so
    // /catchup forwards + sheets it under the correct name (when the source
    // message can't be edited).
    if (text && /^\/fixname\b/i.test(text.trim())) {
      const { handleFixNameCommand } = require("./catchupHandler");
      return await handleFixNameCommand(ctx);
    }

    // /resolve — cover-to-page assignment for paused/ambiguous briefs.
    // Routed HERE (text-regex on bot.on "message") rather than via
    // bot.command("resolve") because in a multi-bot group (Monetization
    // Team + AI has 3 bots) Telegram doesn't reliably deliver a bare
    // "/resolve" to a specific bot through the command mechanism, so it
    // silently did nothing. This path fires for every message the bot sees
    // (privacy off), so bare /resolve works just like /sortsheets etc.
    if (text && /^\/resolve\b/i.test(text.trim())) {
      const { handleResolveCommand } = require("./resolveHandler");
      return await handleResolveCommand(ctx);
    }

    // /syncsheets — backfill missing sheet rows from DB. Idempotent, only
    // fills nulls. No Telegram re-forwarding — sheets only.
    if (text && /^\/syncsheets\b/i.test(text.trim())) {
      return await handleSyncSheetsCommand(ctx);
    }

    // /centersheets — one-time column-wide center formatting on every
    // configured sheet. Future rows then inherit center alignment from
    // column formatting, so no per-write API cost.
    if (text && /^\/centersheets\b/i.test(text.trim())) {
      return await handleCenterSheetsCommand(ctx);
    }

    // /sortsheets [@handle …] — re-sort per-page rev sheet(s) chronologically
    // by date. No args = all enabled pages; @handles = just those (test one
    // first). Master sheet excluded (its colored rows + day-bars need care).
    if (text && /^\/sortsheets\b/i.test(text.trim())) {
      return await handleSortSheetsCommand(ctx);
    }

    // /briefai [days] — review the Brief-AI shadow log: agreement rate +
    // recent disagreements between the LLM's read and the heuristics. Read-only.
    if (text && /^\/briefai\b/i.test(text.trim())) {
      return await handleBriefAICommand(ctx);
    }

    // /fixundistributed [go] [@handle …] — pin the dateless "Undistributed
    // Funds Allocation" row to 6/24/22 across per-page sheets + re-sort.
    // Dry-run by default; "go" applies.
    if (text && /^\/fixundistributed\b/i.test(text.trim())) {
      return await handleFixUndistributedCommand(ctx);
    }

    // /fixdropdowns [go] [@handle …] — snap Ad Type / Post Type / Post Duration
    // cells to each sheet's real dropdown options (kills red "invalid" flags).
    // Dry-run by default; "go" applies.
    if (text && /^\/fixdropdowns\b/i.test(text.trim())) {
      return await handleFixDropdownsCommand(ctx);
    }

    // /remove <message link|id> [@page …] — whole-adset takedown by link,
    // runnable from Monetization (no reply needed in the ads chat). Deletes
    // every page's forwarded post + master & per-page sheet rows + DB.
    if (text && /^\/remove\b/i.test(text.trim())) {
      const { handleRemoveCommand } = require("./updateHandler");
      return await handleRemoveCommand(ctx);
    }

    // /auditnif — read-only scan of every per-page sheet's Post Duration
    // column (F) for stray "… NIF" values (legacy pre-fix rows). Reports
    // only; makes no edits.
    if (text && /^\/auditnif\b/i.test(text.trim())) {
      return await handleAuditNifCommand(ctx);
    }

    // /auditdupes [months] — read-only scan for duplicate ad entries (same
    // client + date + price, price > $0) in every per-page sheet. Defaults to
    // April + May; pass numbers to override (e.g. "/auditdupes 3 4 5").
    if (text && /^\/auditdupes\b/i.test(text.trim())) {
      return await handleAuditDupesCommand(ctx);
    }

    // /auditcols — read-only check that every per-page sheet's header row
    // matches the standard layout (Post Type=E, Post Duration=F, Ad Price=G,
    // Notes=H). Flags sheets shifted by an extra column (@bestofhumors case).
    if (text && /^\/auditcols\b/i.test(text.trim())) {
      return await handleAuditColsCommand(ctx);
    }

    // /auditdates — read-only scan for out-of-range Date Posted values across
    // every per-page sheet (future-year typos like "2/26/27", ancient dates).
    if (text && /^\/auditdates\b/i.test(text.trim())) {
      return await handleAuditDatesCommand(ctx);
    }

    // /auditmissing — reconcile DB vs sheets: ads that forwarded successfully
    // but whose per-page sheet row can't be found in the actual sheet (the
    // genuine "sent but never sheeted" cases). Read-only.
    if (text && /^\/auditmissing\b/i.test(text.trim())) {
      return await handleAuditMissingCommand(ctx);
    }

    // /audit — run all sheet audits + the DB↔sheet reconciliation in one sweep.
    // (\b after "audit" means this never matches /auditdupes, /auditmissing, …)
    if (text && /^\/audit\b/i.test(text.trim())) {
      return await handleAuditCommand(ctx);
    }

    // /revenue <month> [year] — total the master sheet's price column for a
    // month (works for any month, incl. pre-DB ones like May). Read-only.
    if (text && /^\/revenue\b/i.test(text.trim())) {
      return await handleRevenueCommand(ctx);
    }

    // /reconcile <month> [@page…] — GROUND-TRUTH three-way count check: for each
    // (client × page) live in the Internal Network Ads chat, compare the count
    // against the master sheet and that page's P/L. Read-only — reports only.
    if (text && /^\/reconcile\b/i.test(text.trim())) {
      return await handleReconcileCommand(ctx);
    }

    // /bonus [M/D] <paste "$amount @page" lines> — bulk-write monthly bonus
    // payouts straight into each page's P/L (NEVER the master sheet), dated
    // end-of-month, then sort into place. Stopgap until the ledger revamp.
    if (text && /^\/bonus\b/i.test(text.trim())) {
      return await handleBonusCommand(ctx);
    }

    // /clips [M/D] <paste "$amount @page Campaign" lines> — bulk-write monthly
    // clipping revenue into each page's P/L (NEVER the master), one row per
    // campaign, dated end-of-month, then sort into place. Mirrors /bonus.
    if (text && /^\/clips\b/i.test(text.trim())) {
      return await handleClipsCommand(ctx);
    }

    // /fixpage @correcthandle — reply to a brief to route its skipped/misspelled
    // page to the right sheet (also the manual counterpart to the confirm buttons).
    if (text && /^\/fixpage\b/i.test(text.trim())) {
      return await handleFixPageCommand(ctx);
    }

    const chatId = String(ctx.chat?.id);

    // Only process messages from allowed groups (production + any test groups)
    if (TARGET_CHAT_IDS.size > 0 && !TARGET_CHAT_IDS.has(chatId)) return;

    if (!text) return;

    // ── Greg-handled brief → skip forwarding (Greg already forwarded per-page) ─
    // Greg's API intake adds <!-- greg-handled --> as the first line of the brief
    // so bm_tracking_bot writes to sheets but doesn't re-forward content.
    const isGregHandled = /<!--\s*greg-handled\s*-->/i.test(text);

    // ── "Posted on" reply → flip matching rows from Scheduled → Live ───────────
    if (/^posted on\b/i.test(text.trim())) {
      // Greg-mirrored confirmations carry the greg-handled tag — skip
      // sheet processing here because Greg's postedHandler already
      // updated the master + per-page sheets when it received the
      // contributor's DM. We still let the message stay in the chat
      // for the audit trail.
      if (isGregHandled) {
        console.log("[adHandler] ⏭️  Skipping greg-mirrored Posted-on (already handled by Greg)");
        return;
      }
      const rawHandles = text.split("\n")
        .map((l) => l.trim())
        .filter((l) => l.startsWith("@"))
        .map((l) => l.match(/^@([\w.]+)/)?.[1])
        .filter(Boolean);

      // If this is a Telegram reply, parse the original ad to get the client name
      // so we only flip rows for that specific campaign (not all Scheduled rows with matching pages)
      let clientName  = null;
      let originalList = [];
      const replyText = ctx.message?.reply_to_message?.text || ctx.message?.reply_to_message?.caption;
      if (replyText) {
        const originalParsed = parseAdMessage(replyText, new Date());
        originalList = Array.isArray(originalParsed) ? originalParsed : (originalParsed ? [originalParsed] : []);
        const first = originalList[0];
        if (first?.client) {
          clientName = first.client;
          console.log(`[adHandler] "Posted on" linked to campaign: "${clientName}"`);
        }
      }

      // Fuzzy-correct typos in Posted-on handles against the brief's actual
      // page list. Bounded to the brief's pages only (not the whole registry)
      // so we can't accidentally flip an unrelated handle. Edit distance ≤ 1
      // catches single-character typos (e.g. "oddlyhorrifyinh" → "oddlyhorrifying").
      // Ambiguous corrections (2+ candidates within distance 1) are rejected
      // and the typo is passed through unchanged — better an obvious miss than
      // a silent wrong flip.
      const briefHandles = originalList
        .map((p) => p.pageHandle)
        .filter(Boolean)
        .map((h) => h.toLowerCase());
      const handles = briefHandles.length === 0
        ? rawHandles
        : rawHandles.map((h) => {
            const lower = h.toLowerCase();
            if (briefHandles.includes(lower)) return h; // exact match already
            const candidates = briefHandles.filter((b) => _editDistance(lower, b) <= 1);
            if (candidates.length === 1) {
              console.log(`[adHandler] 🔤 Fuzzy-matched "@${h}" → "@${candidates[0]}" (typo correction)`);
              return candidates[0];
            }
            if (candidates.length > 1) {
              console.warn(`[adHandler] ⚠️ Ambiguous Posted-on handle "@${h}" — matches ${candidates.join(", ")} — leaving as-is`);
            }
            return h;
          });

      // ── Optional date override ─────────────────────────────────────────────
      // VAs sometimes confirm a post days late ("Posted on @goal April 14th").
      // When a date is included in the reply, also update column D in both
      // the master sheet and the per-page sheet to that date — overrides the
      // brief-posting date so the sheet reflects the actual go-live day.
      const overrideDate = extractPostedOnDate(text);

      if (handles.length > 0 && MASTER_SHEET_ID) {
        try {
          const updated = await updateStatusToLive(MASTER_SHEET_ID, TAB_NAME, handles, clientName);
          console.log(`[adHandler] ✅ "Posted on" — marked ${updated} row(s) as Live${clientName ? ` for "${clientName}"` : " (no campaign filter)"}`);
        } catch (err) {
          console.error(`[adHandler] ❌ "Posted on" update error: ${err.message}`);
        }
        // Persist the Posted-on event to DB regardless of whether the
        // sheet update found rows. /syncsheets reads this later to set
        // Status=Live on any rows it backfills (covers the case where
        // the master row didn't exist when "Posted on" first ran).
        adBriefs.markPagesPosted(handles, clientName)
          .then((n) => n > 0 && console.log(`[adHandler] 📥 markPagesPosted: ${n}/${handles.length} page(s) persisted`))
          .catch((err) => console.error(`[adBriefs] markPagesPosted: ${err.message}`));

        if (overrideDate) {
          // Update the ONE placement this "Posted on" confirms — not every row
          // for the client. The reply is to a specific brief whose own scheduled
          // date is the row to move, so we match client+page+THAT date and repin
          // only it. That's what makes it safe for recurring multi-placement
          // clients (FashionNova, Karam) — the old blind client+page match
          // clobbered every one of their rows to a single date (Aug-2026).
          //   • matchDate present -> surgical update (any # of placements is fine)
          //   • matchDate absent  -> ambiguity guard: if >1 row would match, skip
          //                          + warn (fail safe); Status->Live still ran.
          const matchDate = originalList[0]?.datePosted || null;

          let blocked = false;
          if (!matchDate) {
            try {
              if (adBriefs._supabase && clientName && handles.length) {
                const { count } = await adBriefs._supabase
                  .from("ad_brief_pages")
                  .select("id, ad_briefs!inner(client)", { count: "exact", head: true })
                  .eq("ad_briefs.client", clientName)
                  .in("page_handle", handles.map((h) => h.toLowerCase()));
                if ((count || 0) > handles.length) blocked = true;
              }
            } catch (err) {
              blocked = true;
              console.error(`[adHandler] Posted-on ambiguity check failed — skipping date override to be safe: ${err.message}`);
            }
          }

          if (blocked) {
            console.warn(`[adHandler] ⚠️ Posted-on date override SKIPPED — "${clientName}" has multiple placements on ${handles.join(", ")} and no specific brief/date to target.`);
            ctx.reply(
              `⚠️ Date *not* changed — "${clientName}" has multiple placements on ${handles.map((h) => "@" + h).join(", ")} and I couldn't tell which one you meant. ` +
              `Reply directly to the specific brief (so I can target just that date), and I'll update only that entry. Status was still set to Live.`,
              { parse_mode: "Markdown" },
            ).catch(() => {});
          } else {
            const dOpts = matchDate ? { matchDate } : {};
            const scope = matchDate ? ` (only the row dated ${matchDate})` : "";
            // Master sheet: update column D for the matching row(s)
            try {
              const dated = await updateAdDate(MASTER_SHEET_ID, TAB_NAME, handles, clientName, overrideDate, true, dOpts);
              console.log(`[adHandler] ✅ "Posted on" date → "${overrideDate}"${scope} on ${dated} master row(s)`);
            } catch (err) {
              console.error(`[adHandler] ❌ "Posted on" date update (master): ${err.message}`);
            }

            // Per-page sheets: update column D where this handle has a sheet
            for (const handle of handles) {
              if (!isPageEnabled(handle)) continue;
              const sheetId = pagesRegistry.getSheetId(handle);
              if (!sheetId || PLACEHOLDER_PATTERN.test(sheetId)) continue;
              try {
                const dated = await updateAdDate(sheetId, PAGE_TAB_NAME, [handle], clientName, overrideDate, false, dOpts);
                console.log(`[adHandler] ✅ "Posted on" date → "${overrideDate}"${scope} on ${dated} @${handle} sheet row(s)`);
              } catch (err) {
                console.error(`[adHandler] ❌ "Posted on" date update (@${handle}): ${err.message}`);
              }
            }
          }
        }
      }

      // ── NIF reminders start NOW (when the post actually went live) ────────────
      // The NIF window begins at post time, not at brief-forwarding time.
      for (const handle of handles) {
        const item   = originalList.find((p) => p.pageHandle === handle) || originalList[0];
        const nifMs  = parseNifMs(item?.nif);
        if (!nifMs) continue;

        const destChatId = pagesRegistry.getChatId(handle);
        if (!destChatId || PLACEHOLDER_PATTERN.test(String(destChatId))) continue;

        scheduleNifReminder(
          ctx.telegram,
          String(destChatId),
          item?.client || clientName || handle,
          handle,
          nifMs
        );
        console.log(`[adHandler] ⏰ NIF reminder scheduled for @${handle} in ${nifMs / 60000}min`);
      }

      return;
    }

    const date   = ctx.message?.date ? new Date(ctx.message.date * 1000) : new Date();
    const parsed = parseAdMessage(text, date);

    // Not an ad message — ignore silently
    if (!parsed) return;

    // ── Debounce direct briefs (task #47) ───────────────────────────────────
    // Operators sometimes post a brief, immediately notice a typo (wrong day
    // number, wrong price, wrong client), and edit the message. Without a
    // buffer, the bot has already processed the original text — forwarded to
    // 20+ chats, written wrong rows to sheets, persisted the wrong DB row.
    //
    // Defer direct posts by BRIEF_DEBOUNCE_MS (default 2 min). During the
    // wait, edit_message webhook (task #40) updates message_buffer in place.
    // The cron worker (index.js) picks up due briefs, re-reads the latest
    // text from message_buffer, and replays this same handleAdMessage with
    // ctx._isDeferredProcessing=true to skip the defer gate.
    //
    // Skips:
    //   • Wizard handoffs — detected by querying ad_sessions for a 'sent'
    //     session whose internal_brief matches this chat+msg. Wizard writes
    //     that linkage in wizard.js after postAsUserClient succeeds. Beats
    //     the simpler "sender=sales_bolismedia" check because sales might
    //     also post manually using the same account (no wizard involved →
    //     should be debounced normally).
    //   • Already-deferred replays (ctx._isDeferredProcessing) — would loop
    //   • Debounce disabled (BRIEF_DEBOUNCE_MS<=0)
    if (!ctx._isDeferredProcessing) {
      try {
        const pendingBriefs = require("../lib/pendingBriefs");
        if (pendingBriefs.DEBOUNCE_MS > 0) {
          // Is this brief msg the result of a recent wizard approval?
          const sessions = require("../lib/sessions");
          let isWizardHandoff = false;
          if (sessions._supabase) {
            try {
              const { data: wizMatch } = await sessions._supabase
                .from("ad_sessions")
                .select("id")
                .eq("status", "sent")
                .eq("internal_brief->>chatId",    String(ctx.chat.id))
                .eq("internal_brief->>messageId", String(ctx.message.message_id))
                .limit(1);
              isWizardHandoff = !!(wizMatch && wizMatch.length > 0);
            } catch (_) { /* fail-open — debounce if lookup errors */ }
          }
          if (!isWizardHandoff) {
            // ── Supersede guard ────────────────────────────────────────────
            // Operators delete + re-send a brief to fix a typo, change pages,
            // or add a forgotten creative. Telegram never tells the bot about
            // the deletion, so without this every copy would process + forward
            // independently (Stake Day 19: 3 copies, last one media-less).
            //
            // Before deferring THIS copy, cancel any older still-pending copies
            // of the SAME ad in this chat: same client name AND this copy's
            // pages cover every page of the older one (re-post, or a price /
            // copy correction). Robust to price edits and to added pages.
            //
            // Same client on DIFFERENT pages is a separate ad, not a resend —
            // the team routinely posts e.g. an AMG campaign as a @tonsil brief
            // then a @relewans brief seconds apart. Superseding on client name
            // alone silently dropped those (AMG oklou/Slayyyter 11/27–11/29,
            // Buzz Me Up 9/4 + 9/8). Both stay pending and process normally.
            try {
              const { decideSupersede } = require("../lib/supersedeRule");
              const resolveHandle = (h) => pagesRegistry.resolveHandle(h, 1);
              // NOTE: `parsedList` is declared later in this function (const →
              // temporal dead zone), so derive the client from `parsed` here,
              // which is already in scope. Referencing parsedList threw
              // "Cannot access 'parsedList' before initialization" on every
              // brief, silently disabling the whole supersede guard.
              const thisClient = ((Array.isArray(parsed) ? parsed[0] : parsed)?.client || "")
                .trim().toLowerCase();
              if (thisClient) {
                const open = await pendingBriefs.listOpenForChat(ctx.chat.id, ctx.message.message_id);
                for (const row of open) {
                  // Read the older copy's text from the buffer and parse its client
                  const olderMsg = (getMessages(ctx.chat.id) || [])
                    .find((m) => m.message_id === row.message_id);
                  const olderText = olderMsg?.text || olderMsg?.caption || "";
                  if (!olderText) continue;
                  const olderParsed = parseAdMessage(olderText, new Date());
                  const verdict = decideSupersede(olderParsed, parsed, { resolveHandle });
                  if (verdict.supersede) {
                    await pendingBriefs.markSuperseded(row.chat_id, row.message_id, ctx.message.message_id);
                    console.log(`[adHandler] ♻️  Superseded older pending copy msg ${row.message_id} ("${verdict.olderClient}", pages: ${verdict.olderPages.map((h) => "@" + h).join(" ") || "none"}) — newer copy ${ctx.message.message_id} covers the same pages and replaces it`);
                  } else if (verdict.reason === "different-pages") {
                    console.log(`[adHandler] 🔀 NOT superseding msg ${row.message_id} ("${verdict.olderClient}") — newer msg ${ctx.message.message_id} is the same client but different pages (older: ${verdict.olderPages.map((h) => "@" + h).join(" ")}; newer: ${verdict.newerPages.map((h) => "@" + h).join(" ") || "none"}; not covered: ${verdict.missingPages.map((h) => "@" + h).join(" ")}). Keeping both — separate ads.`);
                  }
                }
              }
            } catch (err) {
              console.error(`[adHandler] supersede guard error (non-fatal): ${err.message}`);
            }

            const deferred = await pendingBriefs.defer(ctx.chat.id, ctx.message.message_id);
            if (deferred !== undefined) {
              const debounceSec = Math.round(pendingBriefs.DEBOUNCE_MS / 1000);
              console.log(`[adHandler] ⏳ Deferred brief ${ctx.message.message_id} for ${debounceSec}s (edit window)`);
              return; // cron will re-call handleAdMessage in DEBOUNCE_MS
            }
          } else {
            console.log(`[adHandler] ⏭️  Skipping debounce — wizard handoff for msg ${ctx.message.message_id}`);
          }
        }
      } catch (err) {
        console.error(`[adHandler] defer failed (processing immediately): ${err.message}`);
        // Fall through to immediate processing — fail-open
      }
    }

    // Dedup: skip if we already processed this exact message (webhook retry / restart replay)
    const msgId = ctx.message.message_id;
    if (_recentlyProcessed.has(msgId)) {
      console.log(`[adHandler] ⏭️ Skipping duplicate message ${msgId}`);
      return;
    }
    _recentlyProcessed.add(msgId);
    if (_recentlyProcessed.size > DEDUP_MAX_SIZE) {
      // Trim oldest entries (Sets iterate in insertion order)
      const iter = _recentlyProcessed.values();
      for (let i = 0; i < 50; i++) _recentlyProcessed.delete(iter.next().value);
    }

    // Normalise to array so multi-page and single-page use the same code path
    const parsedList = Array.isArray(parsed) ? parsed : [parsed];

    // ── Fuzzy-canonicalize page handles against the registry ────────────────
    // Briefs sometimes typo handles (e.g. @dankquilius / one L instead of
    // the registered @dankquillius / two L's). Resolving early means every
    // downstream lookup (sheet_id, chat_id, auto_forward) hits a canonical
    // handle. Falls through unchanged for unknown handles — we only "fix"
    // a handle when there's a unique fuzzy match within distance 1.
    // Distance-1 (obvious) typos are corrected silently. Anything unresolved
    // with a plausible closest match (≤ distance 3) becomes an interactive
    // CONFIRM prompt ("you sent @X, did you mean @Y?" + Yes/No) rather than a
    // silent guess. Handles with no close match are surfaced as "not registered".
    const unrecognizedHandles = [];   // no good suggestion
    const needConfirm = [];           // { orig, suggested }
    for (const item of parsedList) {
      if (!item.pageHandle) continue;
      const orig = item.pageHandle.toLowerCase().replace(/^@/, "");
      const canonical = pagesRegistry.resolveHandle(item.pageHandle, 1); // silent only for obvious (≤1)
      if (canonical && canonical !== orig) {
        item.pageHandle = canonical;
      } else if (!canonical && !pagesRegistry.getSheetId(item.pageHandle)) {
        const near = pagesRegistry.nearestHandle(orig);
        if (near && near.dist <= 3 && near.handle !== orig && pagesRegistry.getSheetId(near.handle)) {
          needConfirm.push({ orig, suggested: near.handle });
        } else {
          unrecognizedHandles.push(orig);
        }
      }
    }

    // ── Interactive "did you mean?" confirm (one per unresolved-but-close handle) ──
    // Yes routes the page to the suggestion; No points to /fixpage. Callback data
    // carries the brief message id + suggestion so the handler can re-derive the row.
    for (const nc of [...new Map(needConfirm.map((n) => [n.orig, n])).values()]) {
      if (typeof ctx.reply !== "function" || !ctx.message?.message_id) break;
      try {
        await ctx.reply(
          `⚠️ You sent the page \`@${nc.orig}\` — did you mean *@${nc.suggested}*?\n` +
          `_(Revenue + master row are already logged; this just routes it to the right page sheet.)_`,
          { parse_mode: "Markdown", reply_markup: { inline_keyboard: [[
            { text: `✅ Yes, @${nc.suggested}`.slice(0, 60), callback_data: `pgfix:y:${ctx.message.message_id}:${nc.suggested}`.slice(0, 64) },
            { text: "❌ No",                                  callback_data: `pgfix:n:${ctx.message.message_id}:${nc.suggested}`.slice(0, 64) },
          ]] } },
        ).catch(() => {});
      } catch (err) { console.error(`[adHandler] page-confirm prompt (non-fatal): ${err.message}`); }
    }

    // ── Plain alert — handles with NO close match (genuinely new / far off) ──
    if (unrecognizedHandles.length && typeof ctx.reply === "function") {
      try {
        const uniq = [...new Set(unrecognizedHandles)];
        await ctx.reply(
          `⚠️ *${uniq.length} page handle${uniq.length > 1 ? "s" : ""} not recognized* — skipped from the page sheet${uniq.length > 1 ? "s" : ""} (revenue + master row still logged):\n` +
          uniq.map((h) => `• \`@${h}\` — no close match; register it or fix the spelling`).join("\n") +
          `\n\nReply to the brief with \`/fixpage @correcthandle\` to route it, or register the page.`,
          { parse_mode: "Markdown" },
        ).catch(() => {});
      } catch (err) { console.error(`[adHandler] unrecognized-handle alert (non-fatal): ${err.message}`); }
    }

    console.log(
      `[adHandler] Ad detected: "${parsedList[0].client}" / ${parsedList[0].category}` +
      (parsedList.length > 1
        ? ` — ${parsedList.length} pages (bulk ad)`
        : ` / $${parsedList[0].adPrice}` + (parsedList[0].pageHandle ? ` → @${parsedList[0].pageHandle}` : " (no page handle)"))
    );

    // ── Persist brief skeleton to Supabase ─────────────────────────────────────
    // Insert the brief + one row per targeted page BEFORE any side effects so
    // we have stable DB IDs to attach sheet-row numbers + forward outcomes to
    // throughout the rest of this handler. Shared media / per-page media /
    // bundle format get filled in later (after bundle detection runs around
    // line ~902). Forward outcomes get attached in the forwarding loop.
    //
    // Fail-soft: if Supabase is unconfigured or insert fails, briefRowId is
    // null and pageRowIdByHandle is empty — downstream updates silently no-op
    // and the rest of the handler runs unchanged. The DB layer is a
    // tracking/audit add-on, never a hard dependency.
    let briefRowId = null;
    const pageRowIdByHandle = new Map(); // page_handle → ad_brief_pages.id
    try {
      const first = parsedList[0] || {};
      // Total price = sum of per-page prices (handles bulk briefs)
      const totalPrice = parsedList.reduce(
        (sum, p) => sum + (Number.isFinite(p.adPrice) ? p.adPrice : 0),
        0,
      );
      briefRowId = await adBriefs.insertBrief({
        telegramChatId:    Number(chatId),
        telegramMessageId: ctx.message.message_id,
        senderUserId:      ctx.message.from?.id ?? null,
        senderHandle:      ctx.message.from?.username ?? null,
        rawText:           text,
        client:            first.client ?? null,
        category:          first.category ?? null,
        totalPrice,
        postType:          first.postType ?? null,
        postDuration:      first.postDuration ?? null,
        nif:               first.nif ?? null,
        datePosted:        first.datePosted ?? null,
        timeMst:           first.timeMST ?? null,
        // shared_media_file_ids / shared_caption / bundle_format filled later
      });
      if (briefRowId) {
        const pageRows = parsedList
          .filter((p) => p.pageHandle)
          .map((p) => ({
            pageHandle: p.pageHandle.toLowerCase(),
            bulkNum:    p.bulkNum || null,
            pagePrice:  Number.isFinite(p.adPrice) ? p.adPrice : null,
          }));
        const inserted = await adBriefs.insertBriefPages(briefRowId, pageRows);
        for (const [handle, id] of inserted) pageRowIdByHandle.set(handle, id);
        console.log(`[adBriefs] 📥 Persisted brief ${briefRowId.slice(0, 8)}… (${pageRowIdByHandle.size}/${parsedList.length} pages)`);
      }
    } catch (err) {
      console.error(`[adBriefs] ❌ Failed to persist brief: ${err.message}`);
      // Continue — DB persistence is best-effort, doesn't block forwarding
    }

    // ── Write to Master Revenue Sheet ──────────────────────────────────────────
    // masterRowByHandle: handle → { row, seq } (used later to tick checkbox;
    // currentRowNumber() follows the row if a late insert pushed it down)
    const masterRowByHandle = new Map();

    // Row numbers we successfully wrote — flushed to a single batched
    // applyCenterAlignmentBatch call at the end so new rows match the team's
    // existing centered-formatting convention without N extra API calls.
    const masterRowsToFormat = [];
    if (MASTER_SHEET_ID && !PLACEHOLDER_PATTERN.test(MASTER_SHEET_ID)) {

      // insertRowByDate files each row into its date section: current-day rows
      // append at the bottom (with a black day-divider bar above a new day's
      // first brief); late rows (/checkmissed adds, late approvals) go into
      // their own day instead of under today's ads.
      let successCount = 0;
      for (const item of parsedList) {
        const row = buildRow(item);
        try {
          // Hold the opts object so we can read back the Ledger row the mirror
          // wrote (opts.v2LedgerRow) and persist it alongside master_sheet_row.
          // Persist master row number to DB. Runs inside insertRowByDate's
          // tab lock so a concurrent late insert can't shift rows between
          // the write and this save. Explicit error logging so we can match
          // this against the per-page DB update — if master succeeds and
          // per-page fails (the symptom we saw), both logs will be present
          // in Railway and we can compare.
          const pageRowId = item.pageHandle ? pageRowIdByHandle.get(item.pageHandle.toLowerCase()) : null;
          const appendOpts = {
            v2: item,
            dateStr: item.datePosted,
            persistRow: pageRowId
              ? (r) => adBriefs.updatePageSheetRows(pageRowId, { masterSheetRow: r }).catch((dbErr) => {
                  console.error(`[adHandler] ❌ DB persist master_sheet_row for @${item.pageHandle}: ${dbErr.message}`);
                })
              : null,
          };
          const rowNumber = await insertRowByDate(MASTER_SHEET_ID, TAB_NAME, row, appendOpts);
          successCount++;
          if (rowNumber) masterRowsToFormat.push(rowNumber);
          if (item.pageHandle && rowNumber) {
            masterRowByHandle.set(item.pageHandle, { row: rowNumber, seq: appendOpts.rowSeq });
            // Ledger row is only known after the mirror (outside the lock).
            if (pageRowId && appendOpts.v2LedgerRow != null) {
              try {
                await adBriefs.updatePageSheetRows(pageRowId, { ledgerSheetRow: appendOpts.v2LedgerRow });
              } catch (dbErr) {
                console.error(`[adHandler] ❌ DB persist ledger_sheet_row for @${item.pageHandle}: ${dbErr.message}`);
              }
            }
          }
        } catch (err) {
          console.error(`[adHandler] ❌ Master sheet write error for @${item.pageHandle}: ${err.message}`);
          console.error(err.stack);
        }
      }
      console.log(`[adHandler] ✅ Master sheet: wrote ${successCount}/${parsedList.length} row(s) (tab: "${TAB_NAME}")`);

      // Batched format call — center-aligns all newly-written rows in one shot
      if (masterRowsToFormat.length > 0) {
        applyCenterAlignmentBatch(MASTER_SHEET_ID, TAB_NAME, masterRowsToFormat, "K")
          .then(() => console.log(`[adHandler] 🎨 Master sheet: centered ${masterRowsToFormat.length} row(s)`))
          .catch((err) => console.error(`[adHandler] ❌ Center-align master: ${err.message}`));
      }
    } else {
      console.warn("[adHandler] MASTER_SHEET_ID not configured — skipping master sheet.");
    }

    const results = [];

    // ── Write to individual page revenue sheet ────────────────────────────────
    // Gated by ENABLED_PAGES env var — only runs for explicitly enabled handles.
    // Set ENABLED_PAGES=artistswithoutautotune to start; expand as validated.
    // Set ENABLED_PAGES=* to enable for all pages.
    let pageSheetCount = 0;
    // Group successful per-page writes by sheetId so we can format them in
    // one batchUpdate per sheet at the end (rather than one per row).
    const perPageRowsToFormat = new Map(); // sheetId → number[]
    for (const item of parsedList) {
      if (!item.pageHandle || !isPageEnabled(item.pageHandle)) continue;

      const sheetId = pagesRegistry.getSheetId(item.pageHandle);
      if (!sheetId || PLACEHOLDER_PATTERN.test(sheetId)) {
        console.warn(`[adHandler] ⚠️ No sheet ID for @${item.pageHandle} — add to pages.json`);
        continue;
      }

      const row = await buildPageRowSnapped(sheetId, item);
      try {
        // Persist per-page sheet row to DB for audit + retry visibility.
        // Was previously fire-and-forget with .catch(() => {}) but production
        // showed this update silently failing for every brief — DB rows had
        // master_sheet_row set but page_sheet_row=null even though the bot
        // logged "Page sheet write" successfully. Switched to await+explicit
        // error logging so any failure mode (network, supabase quota, etc.)
        // surfaces in Railway logs instead of hiding behind .catch(). Runs
        // via persistRow, inside insertRowByDate's tab lock.
        const pageRowId = pageRowIdByHandle.get(item.pageHandle.toLowerCase());
        if (!pageRowId) {
          console.warn(`[adHandler] ⚠️ DB persist skipped: no pageRowId mapping for @${item.pageHandle} (handle key lookup miss; map has ${pageRowIdByHandle.size} entries)`);
        }
        // Per-page sheets: col A = Client Name (always filled), cols go A→H.
        // Late-dated rows land in their date section, not at the bottom.
        const pageSheetRowNum = await insertRowByDate(sheetId, PAGE_TAB_NAME, row, {
          anchorColumn: "A", endColumn: "H", dateStr: item.datePosted,
          persistRow: pageRowId
            ? (r) => adBriefs.updatePageSheetRows(pageRowId, { pageSheetRow: r }).catch((dbErr) => {
                console.error(`[adHandler] ❌ DB persist page_sheet_row for @${item.pageHandle} (page_row=${pageRowId.slice(0,8)}, sheet_row=${r}): ${dbErr.message}`);
              })
            : null,
        });
        pageSheetCount++;
        if (pageSheetRowNum) {
          if (!perPageRowsToFormat.has(sheetId)) perPageRowsToFormat.set(sheetId, []);
          perPageRowsToFormat.get(sheetId).push(pageSheetRowNum);
        }
        console.log(`[adHandler] ✅ Page sheet write: @${item.pageHandle} → "${PAGE_TAB_NAME}" (sheet row ${pageSheetRowNum}, db row ${pageRowId ? pageRowId.slice(0,8) : "n/a"})`);
      } catch (err) {
        console.error(`[adHandler] ❌ Page sheet error for @${item.pageHandle}: ${err.message}`);
      }
    }
    if (pageSheetCount > 0) {
      console.log(`[adHandler] ✅ Individual page sheets: wrote ${pageSheetCount} row(s)`);
    }

    // Per-page sheet center-align — now safe to fire inline because every
    // Sheets API call goes through the rate limiter in sheets.js (50/min
    // ceiling, bursts queue instead of failing). For a heavy brief the
    // formatting calls will rate-limit themselves and complete after the
    // critical data writes have already landed. /centersheets remains
    // available for one-time column-wide setup if preferred.
    for (const [sheetId, rows] of perPageRowsToFormat) {
      applyCenterAlignmentBatch(sheetId, PAGE_TAB_NAME, rows, "H")
        .catch((err) => console.error(`[adHandler] ❌ Center-align page sheet ${sheetId.slice(0, 8)}…: ${err.message}`));
    }

    // WRITE-ONLY mode (/checkmissed "Add"): the sheets (master + per-page), the
    // Ledger mirror, and the DB rows have all been written above. Stop here so
    // NOTHING forwards — no Results feed, no page chats, no NIF reminders. This
    // is how a missed brief gets recovered into the books without re-posting it.
    if (ctx._writeOnly) {
      console.log(`[adHandler] ✍️  write-only ingest complete for "${parsedList[0]?.client}" — no forwarding`);
      return;
    }

    // ── Forward content + ad brief to each page's Telegram destination ─────────
    // Skip entirely if this brief was sent by Greg's /api/ad/intake — Greg already
    // forwarded per-page creatives directly to each destination.
    if (FORWARDING_ENABLED && !pagesRegistry.isForwardingDisabledGlobally() && !isGregHandled) {

      const adMessageId  = ctx.message.message_id;
      const sourceChatId = chatId;

      // Pre-compute per-handle creative bundles by reading the messageBuffer
      // backwards from the ad brief. Four formats supported (checked in order):
      //
      //   1. Collab — videos with "Host: @page, invite: …" attribution.
      //      getCollabBundlesByPage returns { handle: [video, captionMsgs…, hostMsg] }.
      //
      //   2. Filename — covers uploaded as documents with "@<handle>.jpg"
      //      filenames (e.g. "@thefuck.tv.jpg", "@moist.jpg"). The handle
      //      lives in the file metadata, not surrounding text. Cheapest
      //      attribution for the team — no inline labels needed, no
      //      copy-paste mistakes. getFilenameBundlesByPage.
      //
      //   3. Per-page text labels — media followed by "@PageHandle^" lines.
      //      getContentBundlesByPage.
      //
      //   4. Standard fallback — no attribution detected. Take the last 4
      //      preceding media messages and forward the same set to every
      //      page. Right answer for true shared-creative ads, wrong for
      //      "13 unique covers" ads that didn't use a per-page convention
      //      (logs visible at FORMAT_DETECTED line below).
      //
      // Each parser stops scanning at any unrecognized non-empty text so
      // we never pull media from a previous ad's content. clearBufferUpTo
      // at the end of this handler also keeps cross-ad contamination out.
      // All three scanners now return { byHandle, shared } or null. The
      // `shared` bundle carries unattributed media (e.g. "slides 2-4 for
      // ALL pages" videos) and the IG caption text Danielson types right
      // above the brief — every page receives shared content alongside
      // its per-page attributed cover.
      // Canonicalize scanner output against the registry so byHandle keys
      // match the canonicalized parsedList handles downstream (avoids
      // "no per-page creative" warnings when a Host line typo'd a handle).
      // Also filter scanner output to THIS brief's page list — drops orphan
      // @-named covers / labels from a missing or earlier brief that the
      // backwards-walk pulled in (Stake-after-Knicks bug, 2026-06-06).
      const briefHandles     = new Set(parsedList.map((p) => p.pageHandle?.toLowerCase()).filter(Boolean));
      // Run all three structured scanners and filter EACH to this brief's pages.
      // Collab used to win outright on any match — but a stray "Host: @x invite:"
      // line from an adjacent brief in the buffer (whose PAGE INFO boundary got
      // pruned, so _currentBlock couldn't bound it) matches collab on a single
      // coincidental page and hijacks the whole brief, suppressing the label/
      // filename scanners that would attribute every page (FashionNova → tagged
      // collab, attributed 1, dropped creatives). So instead pick the scanner
      // covering the MOST of the brief's actual pages — a real collab covers all
      // of them, contamination covers ~0-1 and loses.
      const rawCollabBundles   = canonicalizeBundleHandles(getCollabBundlesByPage(sourceChatId, adMessageId));
      const rawFilenameBundles = canonicalizeBundleHandles(getFilenameBundlesByPage(sourceChatId, adMessageId));
      const rawLabelBundles    = canonicalizeBundleHandles(getContentBundlesByPage(sourceChatId, adMessageId));
      const collabBundles    = filterBundleToBriefPages(rawCollabBundles, briefHandles);
      const filenameBundles  = filterBundleToBriefPages(rawFilenameBundles, briefHandles);
      const labelBundles     = filterBundleToBriefPages(rawLabelBundles, briefHandles);
      const collabCov   = collabBundles?.byHandle.size   || 0;
      const filenameCov = filenameBundles?.byHandle.size || 0;
      const labelCov    = labelBundles?.byHandle.size    || 0;
      const useCollab    = collabCov   > 0 && collabCov   >= filenameCov && collabCov >= labelCov;
      const useFilenames = !useCollab && filenameCov > 0 && filenameCov >= labelCov;
      const useLabels    = !useCollab && !useFilenames && labelCov > 0;
      // Pick the active bundle source. When no attribution is detected by
      // any of the three structured scanners, fall back to getStandardBundle:
      // walks backwards collecting ALL preceding media until hitting a
      // previous brief, and captures the IG caption text. Replaces the old
      // "last 4 preceding messages" heuristic which silently dropped slides
      // 1-5 of any 6+ slide carousel.
      const standardBundle   = (!useCollab && !useFilenames && !useLabels)
                             ? getStandardBundle(sourceChatId, adMessageId)
                             : null;
      const activeBundle     = useCollab    ? collabBundles
                             : useFilenames ? filenameBundles
                             : useLabels    ? labelBundles
                             : standardBundle;
      const sharedBundle     = activeBundle?.shared || { media: [], caption: null };
      // fallbackMedia kept as a final escape hatch — used only when the
      // ad message itself isn't in the buffer (so getStandardBundle returns
      // empty). Otherwise sharedBundle has everything.
      const fallbackMedia  = (sharedBundle.media.length === 0 && !useCollab && !useFilenames && !useLabels)
        ? getPrecedingMessages(sourceChatId, adMessageId, 4)
            .filter((m) => m.photo || m.video || m.document || m.animation)
        : [];

      const detectedFormat = useCollab ? "collab"
                           : useFilenames ? "filename-attributed"
                           : useLabels ? "per-page-label"
                           : "standard";
      // True iff we have actual per-handle attribution. Standard fallback
      // has activeBundle set but byHandle is empty by design — every page
      // gets the same shared bundle, no per-page differentiation.
      const isAttributed = useCollab || useFilenames || useLabels;
      const attributedCount = activeBundle?.byHandle.size || 0;
      console.log(
        `[adHandler] 📤 Manual ad — forwarding ` +
        `(format: ${detectedFormat}, attributed: ${attributedCount}, ` +
        `shared media: ${sharedBundle.media.length}, ` +
        `shared caption: ${sharedBundle.caption ? "yes" : "no"}, ` +
        `fallback media: ${fallbackMedia.length})`,
      );

      // ── Brief-AI shadow compare (fire-and-forget, never blocks forward) ──
      // Run Claude over the whole brief block in parallel and flag any place it
      // reads the caption / creative count differently than the heuristics did.
      // Gated behind BRIEF_AI_SHADOW; hard no-op otherwise. Never alters this
      // forward — see lib/briefAI.js.
      if (briefAI.SHADOW_ENABLED) {
        try {
          const serialized = getBriefBlockForAI(sourceChatId, adMessageId);
          if (serialized) {
            const hCap = sharedBundle.caption && !isBareHandleCaption(sharedBundle.caption)
              ? sharedBundle.caption : null;
            const hPages = [...new Set(parsedList.map((p) => p.pageHandle?.toLowerCase()).filter(Boolean))];
            briefAI.shadowCompare(ctx.telegram, RESOLVE_ALERT_CHAT_ID, {
              serialized,
              chatId: sourceChatId,
              briefMessageId: adMessageId,
              heuristic: {
                caption: hCap,
                creativeCount: sharedBundle.media.length || fallbackMedia.length,
                format: detectedFormat,
                pages: hPages,
                client: parsedList[0]?.clientName || null,
              },
              label: `${parsedList[0]?.clientName || "?"} · ${detectedFormat} · ${hPages.length}p`,
            }); // intentionally not awaited
          }
        } catch (err) {
          console.error(`[adHandler] briefAI shadow hook error (non-fatal): ${err.message}`);
        }
      }

      // ── Group / multi-cover detection → pause + cover→page picker ────────
      // Two shapes get routed to the interactive picker (NO sheet writes —
      // already done above):
      //
      //   A. MULTI-GROUP — pages split into creative GROUPS, each with its own
      //      covers + slides + caption ("… for these N pages ^" labels). Can't
      //      be flattened into one bundle.
      //
      //   B. MULTI-COVER "for all" — a SINGLE group carrying ≥2 visually
      //      distinct COVER images with no per-page @handle (e.g. 5 different
      //      "Cover slides for all ^" images + shared slides). The bot can't
      //      tell if those are one-per-page covers or a shared carousel, so it
      //      must ASK rather than blast every cover to every page. (One shared
      //      cover/video → not ambiguous, stays on the silent standard path.)
      //
      // Both pause forwarding and auto-post the cover→page picker to the
      // monetization chat — exactly what /resolve would show. Takes precedence
      // over the cover-only ambiguity pause below.
      let multiGroupHandled = false;
      // Single-destination mode (RESULTS_CHAT_ID set): all creative is forwarded
      // ONCE into the Results feed as-is — there is no per-page forwarding, so
      // there is nothing to map a cover onto. Skip the cover→page assignment
      // machinery entirely (no /resolve session, no "needs cover assignment"
      // pause, no team ping). This is dark whenever RESULTS_CHAT_ID is unset.
      const skipResolve = !!process.env.RESULTS_CHAT_ID;
      try {
        const blockStruct = getBlockStructure(sourceChatId, adMessageId);
        const briefPages = [...new Set(parsedList.map((p) => p.pageHandle?.toLowerCase()).filter(Boolean))];
        const hasAttribution = useCollab || useFilenames || useLabels;
        // Count DISTINCT cover images across the detected group(s) — distinct so
        // a single cover re-sent or duplicated doesn't read as "multiple".
        const coverKey = (m) => { const r = extractMediaRef(m); return r ? r.file_id : (m.document?.file_name || m.message_id); };
        const allCovers = blockStruct ? blockStruct.groups.flatMap((g) => g.covers || []) : [];
        const distinctCovers = new Set(allCovers.map(coverKey)).size;
        const multiCoverForAll = (
          !!blockStruct
          && !blockStruct.isMultiGroup
          && !hasAttribution            // no @handle mapping to trust
          && distinctCovers >= 2        // ≥2 distinct covers → genuinely ambiguous
          && briefPages.length >= 2
        );

        if (!skipResolve && blockStruct && (blockStruct.isMultiGroup || multiCoverForAll) && briefRowId && adBriefs._supabase) {
          const singleGroup = blockStruct.groups.length === 1;
          const serGroups = blockStruct.groups.map((g) => ({
            key:        g.key,
            // Block scanner only captures captions behind an explicit
            // "Caption ^" label; a bare caption above the brief (the common
            // "for all" shape) is captured by getStandardBundle instead — fall
            // back to it so the single group still forwards its caption.
            caption:    g.caption || (singleGroup ? (sharedBundle.caption || null) : null),
            namedPages: g.namedPages || null,
            coverRefs:  (g.covers || []).map(mediaRefWithId).filter(Boolean),
            slideRefs:  (g.slides || []).map(mediaRefWithId).filter(Boolean),
          }));
          const { createGroupSessionAndPrompt } = require("./resolveHandler");
          const created = await createGroupSessionAndPrompt(ctx.telegram, {
            briefId:        briefRowId,
            sourceChatId,
            briefMessageId: ctx.message.message_id,
            briefText:      text,
            pages:          briefPages,
            groups:         serGroups,
            alertChatId:    RESOLVE_ALERT_CHAT_ID,
          });
          if (created) {
            multiGroupHandled = true;
            const shape = blockStruct.isMultiGroup ? `${serGroups.length} groups` : `${distinctCovers} distinct covers (single "for all" group)`;
            console.warn(`[adHandler] 🧩 Brief ${briefRowId.slice(0, 8)} paused for cover→page picker — ${shape}`);
          }
        }
      } catch (err) {
        console.error(`[adHandler] group/multi-cover detection error (non-fatal): ${err.message}`);
      }

      // ── Ambiguous-brief detection + PAUSE ────────────────────────────────
      // Two ambiguity shapes we catch here:
      //
      //   1. PARTIAL labeling: some covers @-named, others not. Filename
      //      scanner attributes the labeled ones but the unlabeled covers
      //      go into shared → wrong attribution for half the pages.
      //
      //   2. NO labeling at all on a multi-page brief: standard fallback
      //      runs and bundles every preceding media item as "shared" →
      //      every page receives every cover indiscriminately (Danielson's
      //      "Justin @FruitSnacks California Candidates" case fit this).
      //
      // When detected, instead of silently misforwarding, we PAUSE: create
      // a pending_brief_assignments row + tell the admin to /resolve.
      // The forward block below checks this flag and skips per-page sends.
      const briefHandleCount = new Set(
        parsedList.map((p) => p.pageHandle?.toLowerCase()).filter(Boolean),
      ).size;
      // NOTE (2026-06-07): `ambiguousPartial` is DISABLED for filename
      // attribution. It used to fire whenever a filename-attributed brief
      // had fewer @-covers than pages + any shared media — but that's the
      // SHAPE OF DANIELSON'S STANDARD HYBRID BRIEF: some pages get a unique
      // @<handle>.jpg cover, the rest just take the shared "slides for ALL".
      // @-filenames are UNAMBIGUOUS by definition (the filename says exactly
      // which page each cover belongs to), so partial coverage is not
      // ambiguous — the uncovered pages simply receive shared media + brief.
      //
      // The old gate paused EVERY hybrid brief for a /resolve that operators
      // never ran, and a later media-less re-post would then force-forward
      // junk (Stake Day 19 disaster, msgs 66706/66731 paused → 66733 sent
      // empty). Forwarding partial-coverage filename briefs directly is the
      // correct behavior: covered pages get cover+shared, uncovered pages get
      // shared-only. If an operator genuinely forgot to @-name a cover, it
      // lands in every page's shared bundle — recoverable via /update, far
      // less damaging than a silent pause.
      //
      // Genuine ambiguity (a pile of UNNAMED covers, one per page, no naming
      // at all) is still caught by `ambiguousNoLabels` below.
      const ambiguousPartial = false;
      const ambiguousNoLabels = (
        detectedFormat === "standard"
        && briefHandleCount >= 2
        && sharedBundle.media.length >= briefHandleCount     // at least 1 cover per page expected
      );
      // Per-page-label format can also be ambiguous: the scanner detected
      // SOMETHING that looked label-like (e.g. "Covers for ALL ^") but
      // didn't actually attribute any of the brief's pages. Symptom:
      // detectedFormat="per-page-label" but attributedCount < pages.
      const ambiguousLabelMiss = (
        detectedFormat === "per-page-label"
        && briefHandleCount > 1
        && attributedCount < briefHandleCount
        && sharedBundle.media.length > 0
      );
      const isAmbiguousBrief = ambiguousPartial || ambiguousNoLabels || ambiguousLabelMiss;
      let isPaused = false;
      // Multi-group already paused + created its own (richer) session above —
      // don't ALSO run the cover-only ambiguity pause for the same brief.
      if (multiGroupHandled) isPaused = true;
      if (!skipResolve && !multiGroupHandled && isAmbiguousBrief && briefRowId && adBriefs._supabase) {
        try {
          const unattributedRefs = sharedBundle.media.map((m, i) => extractMediaRef(m)
            ? { ...extractMediaRef(m), idx: i, msg_id: m.message_id || `synth-${i}`, file_name: m.document?.file_name || m.video?.file_name || null }
            : null
          ).filter(Boolean);
          const briefPages = [...new Set(parsedList.map((p) => p.pageHandle?.toLowerCase()).filter(Boolean))];

          // Create paused session — /resolve picks it up
          const { data: pba, error: pbaErr } = await adBriefs._supabase
            .from("pending_brief_assignments")
            .insert({
              brief_id:         briefRowId,
              source_chat_id:   Number(chatId),
              brief_message_id: ctx.message.message_id,
              brief_text:       (text || "").slice(0, 1000),
              pages:            briefPages,
              unattributed:     unattributedRefs,
              assignments:      {},
              status:           "awaiting",
              expires_at:       new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
            })
            .select()
            .single();
          if (pbaErr) throw new Error(pbaErr.message);

          isPaused = true;
          const adminId = parseInt(process.env.WIZARD_ADMIN_USER_ID || "0", 10);
          const sessionShort = pba.id.slice(0, 8);
          const briefShort   = briefRowId.slice(0, 8);
          const briefSnippet = (ctx.message?.text || "").split("\n").slice(0, 2).join("\n");
          const ambKind = ambiguousNoLabels ? "no labels" : ambiguousLabelMiss ? "label-format misattribution" : "partial labels";
          // Where to post the assignment prompt. Prefer the Monetization
          // Team + AI chat (RESOLVE_ALERT_CHAT_ID / SALES_TEAM_CHAT_ID) so the
          // team sees it + the reminder cron can re-ping there; then admin DM;
          // then the source chat as a last resort so a paused brief is NEVER
          // silent (the SESH brief paused with WIZARD_ADMIN_USER_ID unset →
          // session created, prompt_chat_id null, 0 prompts sent).
          // ctx._resolvePromptChatId is set by /catchup so a recovered brief's
          // picker lands in the chat the operator ran /catchup from
          // (Monetization), NOT the source ads chat the team watches.
          const promptTarget = ctx._resolvePromptChatId || RESOLVE_ALERT_CHAT_ID || adminId || ctx.chat?.id;
          const promptWhere = ctx._resolvePromptChatId ? "catchup chat" : RESOLVE_ALERT_CHAT_ID ? "monetization chat" : adminId ? "admin DM" : "source chat";
          console.warn(`[adHandler] ⏸️ PAUSED BRIEF ${briefShort} — ${ambKind}, session ${sessionShort}, prompting ${promptWhere} ${promptTarget}`);

          if (promptTarget) {
            // Heads-up first, then the interactive UI (per-cover prompts with
            // page buttons). Operator never needs to type /resolve manually.
            try {
              await ctx.telegram.sendMessage(promptTarget,
                "⏸️ *Brief paused — needs cover assignment*\n" +
                "─────────────────────────\n" +
                `*Brief:* \`${briefSnippet.replace(/[_*`\[]/g, (c) => "\\" + c).slice(0, 160)}…\`\n` +
                `*Pages:* ${briefHandleCount} · *Unlabeled covers:* ${unattributedRefs.length} · *Type:* ${ambiguousNoLabels ? "no labels at all" : "partial labels"}\n\n` +
                "Per-page forwarding *did not run* — would have misattributed covers.\n" +
                `Tap a page button under each cover below to assign (or run \`/resolve ${briefShort}\`). Auto-forwards when all are assigned.`,
                { parse_mode: "Markdown" }
              );
              const { postAssignmentUI } = require("./resolveHandler");
              await postAssignmentUI(ctx.telegram, promptTarget, pba.id);
            } catch (err) {
              console.error(`[adHandler] auto-trigger /resolve UI failed: ${err.message}`);
              // Last-ditch: a plain instructional message to the source chat
              // so the pause still surfaces even if the rich UI post failed.
              ctx.telegram.sendMessage(promptTarget,
                `⏸️ Brief paused — ${unattributedRefs.length} unnamed cover(s) for ${briefHandleCount} pages need assignment. Run \`/resolve ${briefShort}\` to map them.`,
                { parse_mode: "Markdown" }
              ).catch(() => {});
            }
          } else {
            console.error(`[adHandler] ⚠️ Brief paused but no prompt target (no admin + no chat id) — session ${sessionShort} awaiting manual /resolve`);
          }
        } catch (err) {
          console.error(`[adHandler] ambiguous-brief pause failed (forwarding will proceed): ${err.message}`);
          // Fail-open — if we can't persist the paused session, fall through
          // to current behavior rather than blocking the forward entirely
          isPaused = false;
        }
      }

      // ── "Couldn't classify format" advisory (NON-BLOCKING) ──────────────
      // The scanners found per-page creative (@-named files or "@handle ^"
      // labels) but, after filtering to THIS brief's pages, none of it
      // matched — so the brief fell through to the "standard / shared-to-all"
      // path. That's a classification misfire: either the creative belongs to
      // a different brief that the backwards-walk pulled in (Stake-after-Knicks
      // contamination), or the @-handles are misspelled / not in the registry.
      // We do NOT pause (forwarding proceeds as standard — pausing here caused
      // the Day-19 empty-send disaster); we just post a heads-up so a human can
      // /resolve it if the auto-guess was wrong. Never silent, never blocking.
      try {
        const rawAttribCount = (rawFilenameBundles?.byHandle.size || 0) + (rawLabelBundles?.byHandle.size || 0);
        const unclassified = (
          !multiGroupHandled && !isPaused
          && detectedFormat === "standard"
          && rawAttribCount > 0      // per-page creative WAS detected…
          && attributedCount === 0   // …but none matched this brief's pages
        );
        if (unclassified && RESOLVE_ALERT_CHAT_ID) {
          const seenHandles = [
            ...Object.keys(rawFilenameBundles?.byHandle ? Object.fromEntries(rawFilenameBundles.byHandle) : {}),
            ...Object.keys(rawLabelBundles?.byHandle ? Object.fromEntries(rawLabelBundles.byHandle) : {}),
          ];
          const seenStr = [...new Set(seenHandles)].slice(0, 12).map((h) => `@${h}`).join(", ") || "—";
          const briefShort = briefRowId ? briefRowId.slice(0, 8) : "?";
          const briefSnippet = (ctx.message?.text || "").split("\n").slice(0, 2).join(" / ").slice(0, 160);
          console.warn(`[adHandler] ⚠️ UNCLASSIFIED brief ${briefShort} — detected per-page creative for [${seenStr}] but none match brief pages; forwarded as standard`);
          await ctx.telegram.sendMessage(RESOLVE_ALERT_CHAT_ID,
            "⚠️ *Couldn't confidently classify this brief*\n" +
            "─────────────────────────\n" +
            `*Brief:* \`${briefSnippet.replace(/[_*`\[]/g, (c) => "\\" + c)}…\`\n` +
            `*Pages (${briefHandleCount}):* ${[...briefHandles].slice(0, 12).map((h) => `@${h}`).join(", ")}\n\n` +
            `I found per-page creative labeled for ${seenStr}, but *none of those match this brief's pages* — likely a misspelled @handle or creative from a different brief.\n\n` +
            `➡️ Forwarded as a *standard / shared-to-all* brief (every page got the same creative + brief). ` +
            `If covers should map per-page instead, run \`/resolve ${briefShort}\`.`,
            { parse_mode: "Markdown" }
          ).catch((e) => console.error(`[adHandler] unclassified advisory send failed: ${e.message}`));
        }
      } catch (err) {
        console.error(`[adHandler] unclassified-format advisory error (non-fatal): ${err.message}`);
      }

      // ── Persist bundle info to DB ────────────────────────────────────────
      // Now that bundle detection has run, attach shared media/caption + format
      // to the brief row, and per-page media/caption to each page row. Media
      // is stored as JSONB [{file_id, kind}, …] so /replay can re-send via
      // the right Telegram method (sendPhoto / sendVideo / etc.) without
      // having to scan the in-memory buffer.
      if (briefRowId) {
        try {
          const sharedMedia = sharedBundle.media.map(extractMediaRef).filter(Boolean);
          if (sharedMedia.length > 0 || sharedBundle.caption || detectedFormat) {
            const sb = adBriefs._supabase;
            if (sb) {
              sb.from("ad_briefs").update({
                shared_media:   sharedMedia,
                shared_caption: sharedBundle.caption ?? null,
                bundle_format:  detectedFormat,
              }).eq("id", briefRowId).then(({ error }) => {
                if (error) console.error("[adBriefs] update brief bundle:", error.message);
              });
            }
          }
          if (activeBundle) {
            for (const [handle, bundle] of activeBundle.byHandle) {
              const pageRowId = pageRowIdByHandle.get(handle);
              if (!pageRowId) continue;
              const media = (bundle.media || []).map(extractMediaRef).filter(Boolean);
              if (media.length === 0 && !bundle.caption) continue;
              const sb = adBriefs._supabase;
              if (sb) {
                sb.from("ad_brief_pages").update({
                  page_media:   media,
                  page_caption: bundle.caption ?? null,
                }).eq("id", pageRowId).then(({ error }) => {
                  if (error) console.error(`[adBriefs] update page @${handle}:`, error.message);
                });
              }
            }
          }
        } catch (err) {
          console.error(`[adBriefs] ❌ Failed to update bundle info: ${err.message}`);
        }
      }

      // ── Coverage check ─────────────────────────────────────────────────
      // Cross-reference the brief's page list against what attribution
      // produced. Surfaces three useful signals BEFORE forwarding:
      //   • covered:    pages in brief AND attributed — will get per-page media
      //   • uncovered:  pages in brief BUT not attributed — will get only
      //                 shared media + brief (no cover). Operator should know
      //                 since this often means a missing @-filename or typo.
      //   • orphan:     pages attributed but NOT in the brief — usually a
      //                 typo in a handle-list or filename. The forwarder
      //                 will skip these (only brief-listed pages get sent
      //                 to), so they're surfaced for human review.
      // Skip entirely in standard fallback — there's no per-handle
      // attribution by definition, every page gets the same shared bundle.
      if (isAttributed) {
        const listed     = new Set(parsedList.map((p) => p.pageHandle?.toLowerCase()).filter(Boolean));
        const attributed = new Set([...activeBundle.byHandle.keys()]);
        const covered    = [...listed].filter((h) => attributed.has(h));
        const uncovered  = [...listed].filter((h) => !attributed.has(h));
        const orphan     = [...attributed].filter((h) => !listed.has(h));
        console.log(
          `[adHandler] 📋 Coverage: ${listed.size} in brief · ` +
          `${covered.length} with per-page media · ${uncovered.length} brief-only · ` +
          `${orphan.length} orphan attribution`,
        );
        if (uncovered.length > 0) {
          console.log(`[adHandler]    🟡 Brief-only (no per-page cover): ${uncovered.map((h) => "@" + h).join(", ")}`);
        }
        if (orphan.length > 0) {
          // Orphans are suspicious — likely typo'd handles in a label or
          // handle-list, OR an @-named file for a page not actually in this
          // brief. Either way, that media won't get forwarded (we only loop
          // over brief-listed pages). Flagging so it's visible.
          console.log(`[adHandler]    🔴 Orphan attribution (won't forward): ${orphan.map((h) => "@" + h).join(", ")}`);
        }
      }

      // Only forward for pages that are enabled AND have a configured destination
      const uniqueHandles = [...new Set(
        parsedList.map((p) => p.pageHandle).filter((h) => h && isPageEnabled(h))
      )];

      // PAUSED: ambiguous-brief gate fired above. Skip per-page forwarding
      // entirely — operator will resolve via /resolve, which triggers a
      // re-forward with the correct cover-to-page mapping (Phase 3).
      if (isPaused) {
        console.log(`[adHandler] ⏸️ Per-page forwarding skipped — brief paused for /resolve. ${uniqueHandles.length} pages will be sent once assignments complete.`);
        // Keep sheet writes etc. that already happened above — those are
        // idempotent and operator can /syncsheets to confirm. We just don't
        // send the Telegram forwards yet.
        clearBufferUpTo(chatId, ctx.message.message_id);
        return;
      }

      // ── No-media guard (2026-06-07) ──────────────────────────────────────
      // If a MULTI-PAGE brief reaches this point with ZERO media of any kind
      // — no per-page covers, no shared media, no fallback media — something
      // is wrong. The overwhelmingly common cause: the brief was posted (or
      // re-posted) AFTER its creative had already been pruned from the buffer
      // by an earlier processing of the same campaign. Force-forwarding a
      // media-less "standard" brief to N pages spams every chat with a brief
      // + caption and NO content — exactly the Stake Day 19 failure (msg
      // 66733 sent 12 media-less forwards after 66706/66731 already ran).
      //
      // Rather than blast junk, skip the forward and alert the admin. The
      // real creative-bearing copy already forwarded (or is paused); this
      // empty re-post should not overwrite it. Operator can /replay if this
      // was a genuine standalone text brief that legitimately had no media.
      const noMediaAtAll =
        (!activeBundle || activeBundle.byHandle.size === 0) &&
        sharedBundle.media.length === 0 &&
        fallbackMedia.length === 0;
      if (noMediaAtAll && uniqueHandles.length >= 2) {
        console.warn(
          `[adHandler] 🚫 Skipping media-less multi-page brief (${uniqueHandles.length} pages, ` +
          `format: ${detectedFormat}). Likely a re-post after the creative was pruned from the buffer. ` +
          `Not force-forwarding empty content.`,
        );
        const adminId = parseInt(process.env.WIZARD_ADMIN_USER_ID || "0", 10);
        if (adminId) {
          ctx.telegram.sendMessage(adminId,
            "🚫 *Skipped a media-less brief*\n" +
            "─────────────────────────\n" +
            `*Brief:* \`${(ctx.message?.text || "").split("\n")[0].slice(0, 80)}\`\n` +
            `*Pages:* ${uniqueHandles.length} · *Media found:* none\n\n` +
            "This looks like a duplicate/re-post after the creative was already " +
            "consumed by an earlier copy. I did *not* forward empty content to the pages.\n\n" +
            "If this was a real standalone brief, reply `/replay` to it.",
            { parse_mode: "Markdown" }
          ).catch(() => {});
        }
        clearBufferUpTo(chatId, ctx.message.message_id);
        return;
      }

      let forwardOk      = 0;
      let forwardSkipped = 0;

      // Track which destination chats have already received the ad brief
      // to prevent sending the same brief 3-4x when multiple handles share a channel
      const forwardedDestinations = new Set();

      // Collect side-effect work to flush in a single batched call AFTER
      // the per-page forward loop completes. Before: each successful
      // forward triggered 2 sheet writes (markForwarded + appendReminder),
      // so a 25-page brief = 50+ writes/min and Google Sheets API quota
      // (60 writes/min/user) would kick in and silently drop half of them.
      // After: collect during the loop, flush once = 2 calls total.
      const masterRowsToMark = [];
      const remindersToQueue = [];

      // ── Single-destination mode ────────────────────────────────────────────
      // When RESULTS_CHAT_ID is set, we STOP per-page forwarding entirely and
      // instead forward the original brief + its shared media ONCE into the
      // "Internal Network Ads results" chat. All sheet/DB writes (done above in
      // Phase A) are untouched. The per-page loop below still runs so each page
      // gets its DB "forwarded" mark, master "Forwarded" tick, and NIF reminder —
      // it just skips the Telegram sends. The single results message-id is stored
      // as each page's brief id so /update edits retarget to it. Fail-open.
      const RESULTS_CHAT_ID = process.env.RESULTS_CHAT_ID;
      const singleDest = !!RESULTS_CHAT_ID;
      let resultsBriefMsgId = null;
      if (singleDest) {
        // Send ALL the creative posted with this brief — no attribution parsing,
        // just every media message back to the previous brief — then the brief last.
        try {
          const allBundle = getStandardBundle(sourceChatId, adMessageId);
          const creativeIds = (allBundle?.media || []).map((m) => m && m.message_id).filter(Boolean);
          for (const mid of creativeIds) {
            try { await ctx.telegram.forwardMessage(String(RESULTS_CHAT_ID), sourceChatId, mid); }
            catch (e) { console.error(`[adHandler] ❌ results creative ${mid}: ${e.message}`); }
          }
          const sent = await ctx.telegram.forwardMessage(String(RESULTS_CHAT_ID), sourceChatId, adMessageId);
          resultsBriefMsgId = sent?.message_id ?? null;
          console.log(`[adHandler] ✅ results: forwarded ${creativeIds.length} creative(s) + brief → ${RESULTS_CHAT_ID}`);
        } catch (e) {
          console.error(`[adHandler] ❌ results forward (non-fatal): ${e.message}`);
        }
      }

      for (const handle of uniqueHandles) {
        const destChatId = singleDest ? RESULTS_CHAT_ID : pagesRegistry.getChatId(handle);

        if (!destChatId || PLACEHOLDER_PATTERN.test(String(destChatId))) {
          console.warn(`[adHandler] ⚠️ No Telegram destination configured for @${handle} — skipping forward`);
          forwardSkipped++;
          continue;
        }

        // Dedup by destination chat — skip if we already forwarded the ad brief to
        // this channel. In single-dest mode every page shares the results chat, so
        // dedup would drop all but the first page's bookkeeping — bypass it there.
        const destKey = String(destChatId);
        if (!singleDest && forwardedDestinations.has(destKey)) {
          console.log(`[adHandler] ⏭️ Skipping @${handle} — ad already forwarded to ${destKey}`);
          forwardSkipped++;
          continue;
        }
        if (!singleDest) forwardedDestinations.add(destKey);

        // Collect EVERY message id we send to this page (covers, shared
        // slides, caption, brief) so a later /replay can delete the whole
        // prior forward before re-sending — clean delete+resend, no dupes.
        const forwardedIds = [];

        // ── Per-page attributed bundle (cover etc.) ──────────────────────
        // When attribution detected, look up this handle's specific bundle.
        // Pages NOT in the attribution map get an empty per-page bundle —
        // they still receive shared media + brief below.
        const perPageBundle = activeBundle
          ? (activeBundle.byHandle.get(handle.toLowerCase()) || { media: [], caption: null })
          : { media: fallbackMedia, caption: null };
        const perPageMedia   = perPageBundle.media;
        const perPageCaption = perPageBundle.caption;

        // 1️⃣ Forward per-page attributed media (cover = slide 1)
        // Only warn about missing per-page creative when an ATTRIBUTED
        // bundle is in effect (collab / filename / label). In standard
        // fallback every page receives the same shared bundle by design,
        // so "no per-page creative" isn't a missing-creative bug.
        if (singleDest) {
          // Single-destination mode: per-page media already went once to the
          // results chat above — no per-page media send here.
        } else if (perPageMedia.length === 0 && isAttributed) {
          // We HAVE attribution data but this specific handle isn't in
          // byHandle. Operator typo'd the label / host line, OR the page
          // was added to the brief but its creative wasn't included.
          // Don't forward random media — log and continue. Shared media
          // and brief below still go out so the page isn't totally silent.
          console.warn(`[adHandler] ⚠️ No per-page creative found for @${handle} — sending shared + brief only`);
        } else {
          for (const mediaMsg of perPageMedia) {
            try {
              const sent = await ctx.telegram.forwardMessage(String(destChatId), sourceChatId, mediaMsg.message_id);
              if (sent?.message_id) forwardedIds.push(sent.message_id);
            } catch (err) {
              console.error(`[adHandler] ❌ Forward per-page msg ${mediaMsg.message_id} → @${handle}: ${err.message}`);
            }
          }
          if (perPageMedia.length > 0) {
            console.log(`[adHandler] ✅ Forwarded ${perPageMedia.length} per-page msg(s) → @${handle}`);
          }
        }

        // 2️⃣ Forward shared media (slides 2-4 for ALL pages, etc.)
        // Same set to every destination, in original chronological order.
        if (!singleDest && sharedBundle.media.length > 0) {
          for (const mediaMsg of sharedBundle.media) {
            try {
              const sent = await ctx.telegram.forwardMessage(String(destChatId), sourceChatId, mediaMsg.message_id);
              if (sent?.message_id) forwardedIds.push(sent.message_id);
            } catch (err) {
              console.error(`[adHandler] ❌ Forward shared msg ${mediaMsg.message_id} → @${handle}: ${err.message}`);
            }
          }
          console.log(`[adHandler] ✅ Forwarded ${sharedBundle.media.length} shared msg(s) → @${handle}`);
        }

        // 3️⃣ Caption — a real per-page caption wins over the shared one.
        // Filter EACH candidate for bare-@handle junk BEFORE choosing: a cover
        // whose media caption is just "@page" must NOT suppress the real shared
        // caption. (Old `perPageCaption || shared` then a single bare-handle
        // check let "@page" win the ||, then nulled it → the real IG caption
        // silently dropped on every brief whose cover carried a @handle caption.)
        const _ppCap = perPageCaption && !isBareHandleCaption(perPageCaption) ? perPageCaption : null;
        const _shCap = sharedBundle.caption && !isBareHandleCaption(sharedBundle.caption) ? sharedBundle.caption : null;
        const captionToSend = _ppCap || _shCap;
        if (!singleDest && captionToSend) {
          try {
            const sent = await ctx.telegram.sendMessage(String(destChatId), captionToSend);
            if (sent?.message_id) forwardedIds.push(sent.message_id);
            const source = perPageCaption ? "per-page" : "shared";
            console.log(`[adHandler] 💬 ${source} caption sent → @${handle} (${captionToSend.length} chars)`);
          } catch (err) {
            console.error(`[adHandler] ❌ Caption → @${handle}: ${err.message}`);
          }
        }

        try {
          // Find the parsed item for THIS handle so the per-page brief
          // rewrite can use the right price + bulkNum + nif.
          const parsedItem = parsedList.find((p) => p.pageHandle === handle);
          let briefFwdMsgId;
          if (singleDest) {
            // Brief already forwarded once to the results chat — reuse that id so
            // /update edits (which read the LAST forwarded id) retarget to it.
            briefFwdMsgId = resultsBriefMsgId;
          } else {
            briefFwdMsgId = await forwardToPage(
              ctx.telegram,
              sourceChatId,
              adMessageId,
              ctx.message?.text || ctx.message?.caption || "",
              String(destChatId),
              handle,
              parsedItem
            );
          }
          if (briefFwdMsgId) forwardedIds.push(briefFwdMsgId);
          forwardOk++;

          // ── Mark this page forwarded in the DB ──────────────────────────────
          // Store the FULL set of message ids sent to this page (covers,
          // shared slides, caption, brief) — not just the brief. This lets a
          // later /replay delete the entire prior forward before re-sending
          // (clean delete+resend) AND keeps the brief id available for
          // /update price chat edits. The brief id is last in the array.
          const pageRowId = pageRowIdByHandle.get(handle.toLowerCase());
          if (pageRowId) {
            adBriefs.markPageForwarded(pageRowId, {
              // master_sheet_row was already saved at write time (and is
              // kept current by late-insert shifts) — don't re-send it here.
              messageIds:     forwardedIds.length > 0 ? forwardedIds : null,
            }).catch(() => {});
          }

          // ── Queue "Forwarded" checkbox tick (batched after loop) ────────────
          const masterRef = masterRowByHandle.get(handle);
          if (MASTER_SHEET_ID && masterRef) {
            masterRowsToMark.push(currentRowNumber(MASTER_SHEET_ID, TAB_NAME, masterRef.row, masterRef.seq));
          }

          // ── Queue post-expiry / analytics reminder (batched after loop) ──
          // NIF reminder is scheduled separately from the "Posted on" handler
          // so it starts when the post actually goes live, not at brief-forwarding time.
          const item = parsedList.find((p) => p.pageHandle === handle);
          if (MASTER_SHEET_ID && item) {
            const postDur = parsePostDuration(item.nif);
            if (postDur) {
              const dueAt = new Date(Date.now() + postDur.ms).toISOString();
              remindersToQueue.push({
                handle,
                client:     item.client,
                destChatId: String(destChatId),
                type:       postDur.type,
                dueAt,
              });
            }
          }

        } catch (err) {
          console.error(`[adHandler] ❌ Forward error for @${handle}: ${err.message}`);
          // Record the failure on the page row so /replay can target it later
          const pageRowId = pageRowIdByHandle.get(handle.toLowerCase());
          if (pageRowId) {
            adBriefs.markPageForwardError(pageRowId, err.message || String(err))
              .catch(() => {});
          }
        }
      }

      console.log(
        `[adHandler] 📤 Forward summary: ${forwardOk} sent, ${forwardSkipped} skipped`
      );

      // ── Flush batched side effects (1 sheet call each, not N) ──────────
      if (masterRowsToMark.length > 0) {
        markForwardedBatch(MASTER_SHEET_ID, TAB_NAME, masterRowsToMark)
          .then(() => console.log(`[adHandler] ✅ markForwarded batched: ${masterRowsToMark.length} row(s)`))
          .catch((err) => console.error(`[adHandler] ❌ markForwardedBatch error: ${err.message}`));
      }
      if (remindersToQueue.length > 0) {
        appendRemindersBatch(MASTER_SHEET_ID, remindersToQueue)
          .then(() => console.log(`[adHandler] ✅ appendReminders batched: ${remindersToQueue.length} reminder(s)`))
          .catch((err) => console.error(`[adHandler] ❌ appendRemindersBatch error: ${err.message}`));
      }

      // Clear the buffer up to and including this ad message so stale
      // content from this batch doesn't leak into the next ad's scan.
      clearBufferUpTo(sourceChatId, adMessageId);
    }

    // ── Optional: reply in the chat with a status update ──────────────────────
    // Uncomment the block below if you want the bot to silently confirm each write.
    // (Keep it commented for production to avoid spamming the group.)
    /*
    const summary = results.join("\n");
    await ctx.reply(
      `📊 Revenue logged for *${parsed.client}* ($${parsed.adPrice})\n${summary}`,
      { parse_mode: "Markdown", reply_to_message_id: ctx.message.message_id }
    );
    */

  } catch (err) {
    console.error("[adHandler] Unhandled error:", err.message);
  }
}

/**
 * Route a brief's misspelled/unrecognized page to the correct registered page:
 * write the missing per-page sheet row, repoint the master Page cell, and fix
 * the DB record. Shared by the confirm-button callback and the /fixpage command.
 * Finds the brief by its Telegram message id (falls back to provided text), then
 * the brief's page nearest to `correctHandle` that doesn't already resolve.
 */
async function routeBriefPageToHandle({ telegram, chatId, briefMsgId, correctHandle, briefTextFallback }) {
  const correct = pagesRegistry.resolveHandle(correctHandle) || String(correctHandle || "").toLowerCase().replace(/^@/, "");
  const sheetId = pagesRegistry.getSheetId(correct);
  if (!sheetId || PLACEHOLDER_PATTERN.test(sheetId)) return { ok: false, reason: `@${correct} isn't a registered page with a sheet` };

  let raw = briefTextFallback || null, briefId = null;
  try {
    if (adBriefs._supabase && briefMsgId) {
      const { data } = await adBriefs._supabase.from("ad_briefs")
        .select("id, raw_text").eq("telegram_message_id", briefMsgId)
        .order("received_at", { ascending: false }).limit(1);
      if (data?.[0]) { briefId = data[0].id; raw = data[0].raw_text || raw; }
    }
  } catch (err) { console.error(`[routePage] brief lookup: ${err.message}`); }
  if (!raw) return { ok: false, reason: "couldn't find the brief text" };

  const parsed = parseAdMessage(raw, new Date());
  const list = Array.isArray(parsed) ? parsed : (parsed ? [parsed] : []);
  let best = null, bd = Infinity;
  for (const it of list) {
    const h = (it.pageHandle || "").toLowerCase().replace(/^@/, "");
    if (!h || pagesRegistry.resolveHandle(h)) continue; // skip pages that already resolve
    const d = _editDistance(h, correct);
    if (d < bd) { bd = d; best = it; }
  }
  if (!best) return { ok: false, reason: `no unrecognized page near @${correct} in this brief` };
  const wrong = best.pageHandle.toLowerCase().replace(/^@/, "");

  best.pageHandle = correct;
  const row = await buildPageRowSnapped(sheetId, best);
  // The DB repoint runs as persistRow (inside the tab lock) so a concurrent
  // late insert into this page sheet can't shift the row before it's saved.
  const rowNum = await insertRowByDate(sheetId, PAGE_TAB_NAME, row, {
    anchorColumn: "A", endColumn: "H", dateStr: best.datePosted,
    persistRow: async (r) => {
      try {
        if (adBriefs._supabase && briefId) {
          await adBriefs._supabase.from("ad_brief_pages")
            .update({ page_handle: correct, page_sheet_row: r })
            .eq("brief_id", briefId).eq("page_handle", wrong);
        }
      } catch (err) { console.error(`[routePage] db update: ${err.message}`); }
    },
  });

  let masterFixed = 0;
  try {
    if (MASTER_SHEET_ID && !PLACEHOLDER_PATTERN.test(MASTER_SHEET_ID)) {
      masterFixed = await updateAdPageHandle(MASTER_SHEET_ID, TAB_NAME, wrong, correct, best.client, best.datePosted);
    }
  } catch (err) { console.error(`[routePage] master repoint: ${err.message}`); }

  return { ok: true, wrong, correct, rowNum, masterFixed, price: best.adPrice };
}

// Yes/No callback for the "did you mean @X?" page-confirm prompt.
async function handlePageFixCallback(ctx) {
  try {
    const m = (ctx.callbackQuery?.data || "").match(/^pgfix:(y|n):(\d+):(.+)$/);
    if (!m) return ctx.answerCbQuery().catch(() => {});
    const [, act, msgId, suggested] = m;
    const adminId = parseInt(process.env.WIZARD_ADMIN_USER_ID || "0", 10);
    if (adminId && ctx.from?.id !== adminId) return ctx.answerCbQuery("Not authorized").catch(() => {});
    if (act === "n") {
      await ctx.answerCbQuery("Ok").catch(() => {});
      await ctx.editMessageText(`↩️ Not @${suggested}. Reply to the brief with \`/fixpage @correcthandle\` to set the right page.`, { parse_mode: "Markdown" }).catch(() => {});
      return;
    }
    await ctx.answerCbQuery("Routing…").catch(() => {});
    const res = await routeBriefPageToHandle({ telegram: ctx.telegram, chatId: ctx.chat?.id, briefMsgId: Number(msgId), correctHandle: suggested });
    if (res.ok) {
      await ctx.editMessageText(`✅ Routed @${res.wrong} → *@${res.correct}* — wrote $${res.price} to its sheet (row ${res.rowNum})${res.masterFixed ? `, corrected ${res.masterFixed} master row(s)` : ""}.`, { parse_mode: "Markdown" }).catch(() => {});
    } else {
      await ctx.editMessageText(`❌ Couldn't route: ${res.reason}.`).catch(() => {});
    }
  } catch (err) { console.error(`[pgfix callback] ${err.message}`); ctx.answerCbQuery("Error").catch(() => {}); }
}

// /fixpage @correcthandle — reply to a brief to route its skipped/misspelled page.
async function handleFixPageCommand(ctx) {
  const adminId = parseInt(process.env.WIZARD_ADMIN_USER_ID || "0", 10);
  if (adminId && ctx.from?.id !== adminId) return;
  const m = (ctx.message?.text || "").trim().match(/^\/fixpage(?:@\w+)?\s+@?([\w.]+)/i);
  if (!m) { await ctx.reply("Reply to the brief with `/fixpage @correcthandle`.", { parse_mode: "Markdown" }).catch(() => {}); return; }
  const reply = ctx.message?.reply_to_message;
  if (!reply) { await ctx.reply("Reply to the *brief message* with `/fixpage @handle`.", { parse_mode: "Markdown" }).catch(() => {}); return; }
  const res = await routeBriefPageToHandle({ telegram: ctx.telegram, chatId: ctx.chat?.id, briefMsgId: reply.message_id, correctHandle: m[1], briefTextFallback: reply.text || reply.caption });
  if (res.ok) {
    await ctx.reply(`✅ Routed @${res.wrong} → *@${res.correct}* — wrote $${res.price} to its sheet (row ${res.rowNum})${res.masterFixed ? `, corrected ${res.masterFixed} master row(s)` : ""}.`, { parse_mode: "Markdown" }).catch(() => {});
  } else {
    await ctx.reply(`❌ ${res.reason}.`).catch(() => {});
  }
}

module.exports = { handleAdMessage, extractPostedOnDate, buildPerPageBriefText, handlePageFixCallback, handleFixPageCommand };

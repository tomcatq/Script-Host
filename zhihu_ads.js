/*
 * Zhihu AdBlock, Shadowrocket response script (2026-12-13).
 * Filter rows only in content lists. Answer navigation and comment metadata can
 * look like ads, so don't treat their nested arrays as more lists of cards.
 */
const MAX_DEPTH = 15;
const MAX_BODY_LENGTH = 1024 * 1024;
const MAX_NODES = 20000;

const path = (typeof $request !== "undefined" && $request && $request.url || "").split(/[?#]/, 1)[0];
const stream = /\/(simple-next-render|next-render|next-data|next-bff)\/?$/i.exec(path);
const comment = /\/comment_v\d+\/answers\/\d+\/(list-headers|root_comments?|abstract_comment)\/?$/i.exec(path);
const route = stream ? stream[1] : comment ? comment[1] :
  /\/questions\/\d+(?:\/(?:feeds?|answers))?\/?$/.test(path) ? "questions" :
  /\/answers\/v\d+\/\d+\/?$/.test(path) ? "detail" :
  /\/answers\/\d+\/recommendations\/?$/.test(path) ? "recommendations" : "feed";
const isAnswerList = !!stream || route === "questions" || route === "recommendations";
const isFeed = route === "feed";

// Don't skip a response just because an ad is marked by a badge, an "extra"
// flag, or the escaped JSON in "brief" instead of a conventional ad_info.
const MAY_HAVE_AD = /(?:["_-](?:ad|is_?ad|is_promotion|promotion|commercial_info|mobile_banner|featured_comment_ad|comment_ad|third_business|continuous_consumption_module|market_card|slot_(?:video_)?event_card|biz_type_list|is_force_insert|SvipActivity|metrics_area|panel_text|brief))/i;
const AD_FIELDS = new Set([
  "ad", "ad_info", "adjson", "ad_list", "ad_plugin_infos", "promotion_extra",
  "promotion_info", "ad_extra", "commercial_info", "mobile_banner", "ad_track_url",
  "featured_comment_ad", "comment_ad"
]);
const AD_TYPE = /(^|[_-])(ads?|adverts?|advertisement)([_-]|$)|^(market_card|slot_(video_)?event_card)$/i;
const PROMO_TYPE = /(^|[_-])promotion([_-]|$)/i;
const CONTENT_TYPE = /^(answer|next_answer|question|article|zvideo|pin|comment|content|people)$/i;
const SPONSOR_LABEL = /(?:^|[·•|])\s*(?:广告|合作推广|商业推广|赞助推广|Sponsored|Ad)\s*(?:$|[·•|])/i;

function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function nonEmpty(v) {
  if (Array.isArray(v)) return v.length > 0;
  if (isObject(v)) return Object.keys(v).length > 0;
  return !!v;
}

function isAdType(v) {
  return typeof v === "string" && AD_TYPE.test(v);
}

function isPromoType(v) {
  return typeof v === "string" && PROMO_TYPE.test(v);
}

function isSponsoredLabel(text) {
  return typeof text === "string" && SPONSOR_LABEL.test(text);
}

// Only inspect the UI's disclosure fields, never answer text, titles or comments.
function hasSponsorBadge(part) {
  if (isSponsoredLabel(part.metrics_area?.text)) return true;
  const elements = part.footline?.elements;
  return Array.isArray(elements) && elements.some(el => isSponsoredLabel(el?.text?.panel_text));
}

// Look through presentation wrappers but never follow an answer into its
// author, related answers, third_business, tracking metadata, or an ad slot.
function isAdRow(row, mode) {
  if (!isObject(row)) return false;
  const parts = [row, row.target, row.data, row.origin_data, row.common_card,
    row.data?.target, row.origin_data?.target, row.data?.common_card,
    row.target?.common_card, row.origin_data?.common_card, row.common_card?.feed_content];
  let content = false;
  let reference = false;
  let promoted = false;
  let embedded = false;
  for (const part of parts) {
    if (!isObject(part)) continue;
    const types = [part.type, part.card_type, part.object_type, part.biz_type,
      part.resource_type, part.business_type, part.style];
    const extra = part.extra;
    if (types.some(isAdType) || isAdType(extra?.type) || part.is_ad === true ||
        part.isAd === true || extra?.type === "SvipActivity" || hasSponsorBadge(part)) return true;
    if (typeof part.brief === "string" &&
        /"(?:type|source)"\s*:\s*"(?:ad|advert|feed_advert)"/i.test(part.brief)) return true;

    const biz = Array.isArray(part.biz_type_list) ? part.biz_type_list : [];
    if (part.answer_id || part.next_answer_id || part.answer || part.next_guide ||
        biz.includes("answer") || part.type === "next_answer" ||
        (part.id && (part.content || part.structured_content))) reference = true;
    if (types.some(t => typeof t === "string" && CONTENT_TYPE.test(t))) content = true;
    if (nonEmpty(extra?.promotion) || extra?.business_ext_map?.is_force_insert === true) promoted = true;
    if (types.some(isPromoType) || isPromoType(extra?.type) || part.is_promotion === true ||
        biz.some(isAdType) || biz.some(isPromoType) || nonEmpty(part.ad) || nonEmpty(part.adjson) ||
        nonEmpty(part.ad_info) || nonEmpty(part.promotion_extra) || nonEmpty(part.ad_extra)) embedded = true;
  }
  // A cursor or real answer can carry ad metadata for a slot below it.
  // Preserve that row and strip only the slot when walking the response.
  if ((reference && mode === "answers") || (content && mode === "comments")) return false;
  if (promoted) return true;
  if (content) return false;
  // A standalone card can wrap the entire ad. On an answer the same card
  // is only one field, removed separately by clean(). Limit this to one level.
  if (mode !== "card") {
    for (const part of parts) {
      if (isObject(part?.card) && isAdRow(part.card, "card")) return true;
    }
  }
  return embedded;
}

function hasNextPage(obj) {
  return !!(obj.paging && (obj.paging.next || obj.paging.is_end === false));
}

function filterRows(rows, mode, hasMore, edits) {
  if (rows.length > MAX_NODES - edits.visited) throw new Error("list limit");
  let kept = 0;
  for (const row of rows) {
    // A structured answer can include ordinary links, citations and images.
    if (mode === "segments" && row?.type !== "card" && !isAdType(row?.type)) {
      rows[kept++] = row;
    } else if (!isAdRow(row, mode)) {
      rows[kept++] = row;
    }
  }
  if (mode === "answers" || mode === "comments") edits.rows += rows.length;
  if (kept === rows.length) return;
  // No entries were overwritten if kept is zero. Avoid sending an empty page
  // that would strand the iOS reader even though the server supplied a cursor.
  if (kept === 0 && hasMore && (mode === "answers" || mode === "comments")) {
    edits.held += rows.length;
    return;
  }
  edits.removed += rows.length - kept;
  rows.length = kept;
}

function clean(node, depth, edits, envelope, more) {
  if (++edits.visited > MAX_NODES) throw new Error("node limit");
  if (depth > MAX_DEPTH || !node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    if (envelope && (isAnswerList || isFeed || comment)) {
      filterRows(node, isFeed ? "feed" : comment ? "comments" : "answers", more, edits);
    }
    for (const child of node) clean(child, depth + 1, edits, false, false);
    return;
  }
  const hasMore = envelope && (more || hasNextPage(node));
  for (const key of Object.keys(node)) {
    if (key === "paging" || key === "cursor") continue;
    const child = node[key];
    if (AD_FIELDS.has(key) ||
        (key === "third_business" && (isAnswerList || route === "detail" || node.type === "answer")) ||
        (key === "card" && isObject(child) && isAdRow(child, "card")) ||
        (key === "continuous_consumption_module" && route === "list-headers")) {
      delete node[key];
      edits.fields++;
      continue;
    }
    if (!child || typeof child !== "object") continue;
    if (key === "extra" && isObject(child) && "promotion" in child) {
      delete child.promotion;
      edits.fields++;
    }
    // Only the response envelope and its data wrappers contain primary rows.
    // Keep paging and navigation internals out of the row classifier.
    const list = envelope && /^(data|items|answers|feeds)$/.test(key);
    if (Array.isArray(child) && !list) {
      if (/^(cards|card_list|content_card_list|interaction_bar_plugins)$/.test(key)) {
        filterRows(child, "cards", false, edits);
      } else if (key === "segments" && (route === "detail" || isAnswerList)) {
        filterRows(child, "segments", false, edits);
      } else if (isFeed && key === "children") {
        filterRows(child, "feed", false, edits);
      }
    }
    clean(child, depth + 1, edits, list, hasMore);
  }
}

function rewriteResponse(body, edits) {
  const firstChar = body.trimStart()[0];
  if (firstChar !== "{" && firstChar !== "[") {
    edits.status = "non-json";
    return;
  }
  if (!MAY_HAVE_AD.test(body)) {
    edits.status = "no-markers";
    return;
  }

  // Keep long numeric IDs (16+ digits) exact when rewriting JSON in Shadowrocket's JavaScript engine.
  // Only scan if a 16+ digit JSON value is actually present, and anchor on JSON value delimiters
  // (:, [, ,) so decimals like 0.1234567890123456 are never corrupted.
  const longIntegers = [];
  const prefix = "zhihu-integer-" + Math.random().toString(36).slice(2) + "-";
  const json = /[:,\[]\s*-?\d{16,}\s*[,\]\}]/.test(body)
    ? body.replace(/"[^"\\]*(?:\\[\s\S][^"\\]*)*"|([:,\[]\s*)(-?\d{16,})(?=\s*[,\]\}])/g, (token, sep, intToken) => {
        if (!intToken) return token;
        const index = longIntegers.push(intToken) - 1;
        return sep + '"' + prefix + index + '"';
      })
    : body;
  const obj = JSON.parse(json);
  if (!obj || typeof obj !== "object") return;

  clean(obj, 0, edits, true, false);
  if (!edits.fields && !edits.removed) return;
  if (!longIntegers.length) return JSON.stringify(obj);
  const placeholder = new RegExp('"' + prefix + '(\\d+)"', "g");
  return JSON.stringify(obj).replace(placeholder, (_, index) => longIntegers[index]);
}

(function main() {
  const body = typeof $response !== "undefined" && $response && $response.body;
  const edits = { visited: 0, fields: 0, rows: 0, removed: 0, held: 0, status: "checked" };
  let result = {};
  try {
    if (typeof body !== "string" || !body) {
      edits.status = "no-body";
    } else if (body.length > MAX_BODY_LENGTH) {
      edits.status = "size-limit";
    } else {
      const out = rewriteResponse(body, edits);
      if (out !== undefined) {
        result = { body: out };
        edits.status = "filtered";
      }
    }
  } catch (e) {
    edits.status = e instanceof SyntaxError ? "parse-error" : "processing-limit";
  }
  // Local diagnostics only. No URLs, identifiers, text or request headers.
  if (!isFeed && typeof console !== "undefined") {
    const counts = edits.status === "filtered" || edits.status === "checked" ?
      " rows=" + edits.rows + " removed=" + edits.removed + " fields=" + edits.fields +
      (edits.held ? " kept-for-paging=" + edits.held : "") : "";
    console.log("[Zhihu 1213] " + route + " " + edits.status + counts);
  }
  $done(result);
})();

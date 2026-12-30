// iHerb Korea promo codes from the supplement blog's posts (title + opening lines), as they
// appear in the blog's public RSS feed. Pure text parsing.
const clean = (s) => String(s || "").replace(/<!\[CDATA\[|\]\]>/g, "").replace(/<[^>]+>/g, " ")
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/[\u200b\ufeff]/g, "").replace(/\s+/g, " ").trim();
const NOT_CODES = new Set(["IHERB", "HTTPS", "HTTP", "WWW", "COM", "APP", "CODE", "CBX9423", "PCODE", "RCODE"]);

function findCode(t) {
  const tries = [
    /pcode=\s*([A-Za-z0-9]{4,20})\b/i,
    /코드\s*(?:는|은|명|:|：|가|이)?\s*[:：]?\s*["'“‘\[(]?\s*([A-Z0-9]{4,20})(?![A-Za-z0-9])/,
    /([A-Z][A-Z0-9]{3,19}|[0-9]+[A-Z][A-Z0-9]{2,18})\s*(?:코드|를 입력|입력)/
  ];
  for (const re of tries) {
    for (const m of t.matchAll(new RegExp(re.source, re.flags.replace("g", "") + "g"))) {
      const c = m[1].toUpperCase();
      if (!NOT_CODES.has(c) && !/^\d+$/.test(c)) return c;
    }
  }
  return "";
}
// The last day it works, as an epoch day. Posts write "1월5일", "9월 17일", "7/25(토)", "26년 1월 15일".
function findEnd(t, postedMs) {
  const m = /(?:(\d{2,4})\s*년\s*)?(\d{1,2})\s*월\s*(\d{1,2})\s*일?[^까]{0,22}까지/.exec(t) || /(?:기한|까지)[^0-9]{0,8}()(\d{1,2})\s*\/\s*(\d{1,2})/.exec(t) || /()(\d{1,2})\s*\/\s*(\d{1,2})[^까]{0,14}까지/.exec(t);
  if (!m || +m[2] < 1 || +m[2] > 12 || +m[3] < 1 || +m[3] > 31) return null;
  const posted = new Date(postedMs + 9 * 3600000);
  let y = m[1] ? (+m[1] < 100 ? 2000 + +m[1] : +m[1]) : posted.getUTCFullYear();
  let day = Date.UTC(y, +m[2] - 1, +m[3]) / 864e5;
  if (!m[1] && day < Math.floor(posted.getTime() / 864e5) - 60) day = Date.UTC(y + 1, +m[2] - 1, +m[3]) / 864e5; // posted in December for January
  return day;
}

export function parsePromoPost({ title, text, link, postedMs }) {
  title = clean(title);
  const body = clean(text).slice(0, 700), t = title + " " + body;
  if (!/아이허브/.test(t) || !/할인|세일|코드/.test(title)) return null;
  const pct = /(\d{1,2})\s*%/.exec(title) || /(\d{1,2})\s*%\s*(?:할인|세일)/.exec(body);
  const code = findCode(body) || findCode(title);
  if (!pct || !code) return null;
  return {
    code, percent: +pct[1], ends: findEnd(title, postedMs) ?? findEnd(body, postedMs), posted: Math.floor((postedMs + 9 * 3600000) / 864e5),
    all: /전\s*품목|전\s*제품/.test(t) || !/마그네슘|유산균|장케어|여성|비타민|오메가|브랜드/.test(title),
    minWon: +((/(\d{1,2})\s*만\s*원?\s*이상/.exec(body) || [])[1] || 0) * 10000,
    appOnly: /앱\s*(?:전용|에서만)|\[앱/.test(t), closed: /종료/.test(title), title: title.slice(0, 80), link: link || ""
  };
}

export function parsePromoFeed(xml) {
  return String(xml).split(/<item>/).slice(1).map((x) => {
    const g = (tag) => (new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`).exec(x) || [])[1] || "";
    const postedMs = Date.parse(clean(g("pubDate")));
    return Number.isFinite(postedMs) ? parsePromoPost({ title: g("title"), text: g("description"), link: clean(g("link")).split("?")[0], postedMs }) : null;
  }).filter(Boolean);
}

// Other sites keep a running table of codes ("NYPRE30 모든 상품 최대 30% 할인 ~26/12/31 (01:59)"). A row
// counts only if it is for everything and another site names the same code, which drops
// codes made for one site and referral codes. `others` may also say when it was added.
const NOT_FOR_ALL = /신규|첫|앱|카드|브랜드|회원/;
export function parsePromoLists({ table, others = [] }, day, src) {
  const text = (h) => clean(String(h || "").replace(/<(script|style)[\s\S]*?<\/\1>/gi, " "));
  const rest = others.map(text), out = [];
  const row = /(?<![A-Za-z0-9])([A-Z0-9]{4,20})\s+([^~%]{0,40}?)(\d{1,2})\s*%\s*할인\s*~\s*(\d{2})\/(\d{1,2})\/(\d{1,2})(?:\s*\((\d{1,2}):(\d{2})\))?/g;
  for (const [, code, what, pct, y, m, d, hh, mm] of text(table).matchAll(row)) {
    if (!/[A-Z]/.test(code) || NOT_CODES.has(code) || out.some((c) => c.code === code)) continue;
    if (!/모든\s*상품|전\s*품목|전\s*제품/.test(what) || NOT_FOR_ALL.test(what)) continue;
    const word = new RegExp(`(?<![A-Za-z0-9])${code}(?![A-Za-z0-9])`);
    if (!rest.some((t) => word.test(t))) continue;
    const ends = Date.UTC(2000 + +y, +m - 1, +d) / 864e5;
    let posted = day;
    for (const t of rest) {
      const a = new RegExp(`(\\d{4})년 (\\d{1,2})월 (\\d{1,2})일(?:(?!\\d{4}년).){0,60}?(?<![A-Za-z0-9])${code}(?![A-Za-z0-9])`).exec(t);
      const added = a ? Date.UTC(+a[1], +a[2] - 1, +a[3]) / 864e5 : NaN;
      if (added <= day && added <= ends && ends - added <= 60) { posted = added; break; }
    }
    out.push({ code, percent: +pct, ends, till: hh ? `${hh.padStart(2, "0")}:${mm}` : "", posted: Math.min(posted, ends), all: true,
      minWon: +((/(\d{1,2})\s*만\s*원?\s*이상/.exec(what) || [])[1] || 0) * 10000, appOnly: false, closed: false, title: "", link: "", src });
  }
  return out;
}
// The blog's own post wins; a listed code fills in the closing time, or stands in when there is no post.
export function addListed(codes, listed) {
  const same = (a, b) => a.code === b.code && Math.abs((a.ends ?? a.posted) - (b.ends ?? b.posted)) <= 45;
  const out = codes.filter((c) => !c.src || !codes.some((b) => !b.src && same(b, c))).map((c) => ({ ...c }));
  for (const l of listed) {
    const c = out.find((x) => same(x, l));
    if (!c) out.push({ ...l });
    else if (c.src || typeof c.ends !== "number" || c.ends === l.ends) { c.ends = l.ends; c.till = l.till; }
  }
  return out.sort((a, b) => b.posted - a.posted);
}

// Keeps a year of codes: what the feed has now plus what was seen before (one entry per post).
export function mergePromos(before, found, day) {
  const by = new Map();
  for (const c of [...(before || []), ...found]) by.set(c.link || c.code + c.posted, c);
  return [...by.values()].filter((c) => day - c.posted <= 400).sort((a, b) => b.posted - a.posted);
}
// Without a stated end ("단 하루", "기한 미정") a code is only trusted for two days.
export function isActive(c, day) {
  if (c.ends === day && c.till && c.till < "06:00") return false; // ended in the small hours
  return !c.closed && day >= c.posted - 1 && day <= (typeof c.ends === "number" ? c.ends : c.posted + 1);
}
// The one worth using now: works on everything, outside the app if possible, biggest discount.
export function currentPromo(codes, day) {
  return (codes || []).filter((c) => c.all && isActive(c, day))
    .sort((a, b) => (a.appOnly ? 1 : 0) - (b.appOnly ? 1 : 0) || b.percent - a.percent || (b.ends || 0) - (a.ends || 0))[0] || null;
}
// How this one compares with the past year's codes for everything: "best" | "good" | "usual".
export function promoGrade(codes, promo, day) {
  const year = (codes || []).filter((c) => c.all && day - c.posted <= 365).map((c) => c.percent).sort((a, b) => a - b);
  if (year.length < 5) return null;
  if (promo.percent >= year[year.length - 1]) return "best";
  return promo.percent > year[Math.floor(year.length / 2)] ? "good" : "usual";
}
// The percentage is a ceiling: each product gets its own rate and some get none, so say so.
export const GRADE_TEXT = { best: "최대 할인율이 최근 1년 중 가장 높아요", good: "최대 할인율이 평소보다 높아요" };
export function endText(c) {
  if (typeof c.ends !== "number") return "마감일 미정";
  const d = new Date(c.ends * 864e5);
  return `${d.getUTCMonth() + 1}월 ${d.getUTCDate()}일${c.till && c.till !== "23:59" ? " " + c.till : ""}까지`;
}
// "31일까지" in the posts often means the small hours of the 31st (NYPRE30: iHerb's cart said "몇 시간 뒤 종료" on the 30th).
export function endNote(c, day) {
  if (typeof c.ends !== "number") return "";
  if (c.ends <= day) return c.till ? `오늘 ${c.till}까지` : "마감일 · 이미 끝났을 수 있어요";
  return c.ends - day === 1 && !(c.till >= "06:00") ? "오늘 밤에 끝날 수 있어요" : "";
}
// iHerb applies ?pcode= to the cart by itself, going by the blog posts; not confirmed from a product link, so the card says to check. Short links and codes that only work in the app stay as they are.
export function withPromo(url, promo) {
  if (!promo || promo.appOnly || !/^[A-Z0-9]{4,20}$/.test(promo.code)) return url;
  try {
    const u = new URL(url);
    if (!/(^|\.)iherb\.com$/i.test(u.hostname)) return url;
    u.searchParams.set("pcode", promo.code);
    return u.href;
  } catch { return url; }
}

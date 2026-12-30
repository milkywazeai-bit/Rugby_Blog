import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePromoPost, parsePromoFeed, mergePromos, currentPromo, isActive, promoGrade, withPromo, endText, endNote } from "../src/promo.js";

const D = (y, m, d) => Date.UTC(y, m - 1, d) / 864e5;
const post = (title, text, y, m, d) => parsePromoPost({ title, text, link: "https://blog.naver.com/x/1", postedMs: Date.UTC(y, m - 1, d, 3) });

test("reads code, ceiling and end date from the ways the posts are written", () => {
  const a = post("아이허브 30% 할인(9월 17일 목요일까지)", "아이허브 30% 할인코드 입니다. 기한 09/17(목) 입니다. 코드는 IH30YRS, 일부 품목 제외 https://www.iherb.com/?rcode=CBX9423&amp;pcode= IH30YRS", 2026, 9, 3);
  assert.deepEqual([a.code, a.percent, a.ends, a.all, a.appOnly], ["IH30YRS", 30, D(2026, 9, 17), true, false]);
  const b = post("(앱전용) 아이허브 22% 할인코드(3월14일 까지)", "코드는 APPM26 입니다. 8만원 이상", 2026, 3, 12);
  assert.deepEqual([b.code, b.appOnly, b.minWon], ["APPM26", true, 80000]);
  assert.equal(post("아이허브 20% 할인코드(1월 3일까지)", "코드는 JAN20", 2026, 12, 29).ends, D(2027, 1, 3)); // over New Year
  assert.equal(post("아이허브 마그네슘 15% 할인코드", "코드는 FEB26MG 2월18일까지", 2026, 2, 14).all, false);
  assert.equal(post("하와이 휴가 다녀왔어요", "코드는 ABCD", 2026, 12, 8), null);
  assert.equal(post("아이허브 20% 할인", "링크로 들어가면 적용됩니다", 2026, 12, 8), null); // no code written down
});

test("feed items come through with their link", () => {
  const xml = `<rss><channel><item><title><![CDATA[아이허브 23% 할인(12월 14일까지)]]></title><link><![CDATA[https://blog.naver.com/x/2?fromRss=true]]></link>
    <description><![CDATA[코드는 26HOLIDAY]]></description><pubDate>Tue, 08 Dec 2026 11:34:21 +0900</pubDate></item><item><title>여수 출장</title><description>x</description><pubDate>Tue, 08 Dec 2026 11:34:21 +0900</pubDate></item></channel></rss>`;
  assert.deepEqual(parsePromoFeed(xml).map((c) => [c.code, c.link, c.ends]), [["26HOLIDAY", "https://blog.naver.com/x/2", D(2026, 12, 14)]]);
});

const c = (code, percent, posted, ends, o = {}) => ({ code, percent, posted, ends, all: true, appOnly: false, closed: false, link: code, ...o });
test("the current code: live, for everything, biggest ceiling, not app-only if there's a choice", () => {
  const list = [c("OLD", 30, 90, 95), c("NOW", 22, 98, 105), c("BIG", 25, 99, 104), c("APP", 40, 99, 105, { appOnly: true }), c("PART", 50, 99, 105, { all: false })];
  assert.equal(currentPromo(list, 100).code, "BIG");
  assert.equal(currentPromo(list, 105).code, "NOW");
  assert.equal(currentPromo(list, 106), null);
  assert.equal(isActive(c("X", 20, 100, null), 101), true);   // no end date: two days only
  assert.equal(isActive(c("X", 20, 100, null), 102), false);
  assert.equal(isActive(c("X", 20, 100, 110, { closed: true }), 101), false);
});

test("grade compares ceilings over a year; merging keeps one per post", () => {
  const past = [20, 20, 22, 22, 24].map((p, i) => c("P" + i, p, 10 * i, 10 * i + 5));
  assert.equal(promoGrade([...past, c("N", 30, 60, 65)], c("N", 30, 60, 65), 60), "best");
  assert.equal(promoGrade([...past, c("N", 24, 60, 65), c("M", 30, 50, 55)], c("N", 24, 60, 65), 60), "good");
  assert.equal(promoGrade([...past, c("N", 20, 60, 65)], c("N", 20, 60, 65), 60), "usual");
  assert.equal(mergePromos([c("A", 20, 1, 2)], [c("A", 20, 1, 3), c("B", 20, 5, 6)], 10).map((x) => x.code + x.ends).join(), "B6,A3");
  assert.equal(endText(c("A", 20, 1, D(2026, 12, 31))), "12월 31일까지");
});

test("warns the evening before, and on the last day that it may be over", () => {
  assert.deepEqual([98, 99, 100].map((day) => endNote(c("A", 20, 90, 100), day)), ["", "오늘 밤에 끝날 수 있어요", "마감일 · 이미 끝났을 수 있어요"]);
  assert.equal(endNote(c("A", 20, 90, null), 90), "");
});

test("the code goes on iHerb links only", () => {
  const p = c("NYPRE30", 30, 1, 2);
  assert.equal(withPromo("https://kr.iherb.com/pr/x/124745", p), "https://kr.iherb.com/pr/x/124745?pcode=NYPRE30");
  assert.equal(withPromo("https://www.iherb.com/search?kw=a", p), "https://www.iherb.com/search?kw=a&pcode=NYPRE30");
  for (const u of ["https://iherb.co/abc", "https://evil.com/iherb.com"]) assert.equal(withPromo(u, p), u);
  assert.equal(withPromo("https://kr.iherb.com/pr/x/1", { ...p, appOnly: true }), "https://kr.iherb.com/pr/x/1");
  assert.equal(withPromo("https://kr.iherb.com/pr/x/1", null), "https://kr.iherb.com/pr/x/1");
});

// Not used by the app yet: iHerb Korea refuses our server (Cloudflare check, tried 2026-12-30), so this
// only works on pages the person opens in their own browser. Checked against the US pages only.
// Reading iHerb's public product and "세일 & 할인" pages (both open to robots; the cart isn't).
// Pure string parsing so the server function and the tests share it.
const decode = (s) => String(s || "").replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d)).replace(/&nbsp;/g, " ").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const text = (html) => decode(String(html || "").replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
const attr = (tag, name) => { const m = new RegExp(`\\s${name}="([^"]*)"`, "i").exec(tag); return m ? decode(m[1]).trim() : ""; };

// {price, currency, inStock, brandCode} from the page's structured data, or null.
export function parseProductPage(html) {
  for (const m of String(html).matchAll(/<script[^>]*application\/ld(?:\+|&#x2B;)json[^>]*>([\s\S]*?)<\/script>/gi)) {
    let j; try { j = JSON.parse(m[1]); } catch { continue; }
    const o = [].concat(j).find((x) => x && x["@type"] === "Product" && x.offers);
    if (!o) continue;
    const offer = [].concat(o.offers)[0] || {};
    const price = Number(String(offer.price ?? "").replace(/,/g, ""));
    if (!(price > 0) || !offer.priceCurrency) continue;
    return { price, currency: offer.priceCurrency, inStock: /InStock/i.test(offer.availability || ""),
      brandCode: (o.brand && o.brand.identifier) || (/data-brand-code="([A-Z0-9]+)"/.exec(html) || [])[1] || "", country: pageCountry(html) };
  }
  return null;
}
export function pageCountry(html) { return (/class="[^"]*\bcc-([a-z]{2})\b/.exec(html) || [])[1] || ""; }

// Every promo code on the page with whatever the page says about it.
export function parseOffersPage(html) {
  const s = String(html), out = new Map();
  const add = (code, o) => {
    code = String(code || "").toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9_-]{2,29}$/.test(code)) return;
    const prev = out.get(code) || { code, title: "", text: "", ends: "", link: "" };
    for (const k of ["title", "text", "ends", "link"]) if (o[k] && !prev[k].includes(o[k])) prev[k] = prev[k] ? (k === "title" || k === "text" ? prev[k] + " / " + o[k] : prev[k]) : o[k];
    out.set(code, prev);
  };
  const codeOf = (url) => (/[?&]pcode=([A-Za-z0-9_-]+)/.exec(url) || [])[1];
  for (const card of s.split(/<li class="promotion-card"/).slice(1)) {
    const body = card.split(/<\/li>/)[0];
    const a = (/<a [^>]*promo[^>]*>|<a [^>]*href="[^"]*pcode=[^"]*"[^>]*>/i.exec(body) || [])[0] || "";
    const code = codeOf(body.replace(/&amp;/g, "&"));
    if (code) add(code, { title: attr(a, "title"), text: [attr(a, "aria-label"), text((/class="promo-text-content">([\s\S]*?)<\/div>/.exec(body) || [])[1])].filter(Boolean).join(" "),
      ends: text((/class="promo-expires-at">([\s\S]*?)<\/div>/.exec(body) || [])[1]), link: attr(a, "href") });
  }
  for (const box of s.split(/<div class="more-ways-to-save-content"/).slice(1)) {
    const code = text((/class="promo-code">([\s\S]*?)<\/strong>/.exec(box.slice(0, 1500)) || [])[1]);
    if (code) add(code, { title: text((/<h3>([\s\S]*?)<\/h3>/.exec(box) || [])[1]), text: text((/<p>([\s\S]*?)<\/p>/.exec(box) || [])[1]), link: attr((/<a [^>]*>/.exec(box) || [])[0] || "", "href") });
  }
  // The pill at the top of the page carries the headline terms ("20% off $80+").
  for (const m of s.matchAll(/<a [^>]*pcode=[^>]*>/g)) { const u = attr(m[0], "href"); add(codeOf(u), { title: attr(m[0], "title"), link: u }); }
  return [...out.values()];
}

// Drives the real apps in a phone-sized browser against the emulators: npm run e2e
// Every scenario is its own person in its own browser, so they all run side by side.
import { createRequire } from "module";
import fs from "fs";
const require = createRequire(import.meta.url);
const { chromium } = require(require.resolve("playwright", { paths: [process.cwd(), "/opt/node-tools/node_modules", "/usr/local/lib/node_modules"] }));
const SHOTS = process.env.E2E_SHOTS || "";
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
const APP = "http://127.0.0.1:5000/?emulator", HEALTH = "http://127.0.0.1:5005/?emulator";
const H = { Authorization: "Bearer owner", "Content-Type": "application/json" };
const DOCS = "http://127.0.0.1:8080/v1/projects/demo-supplement/databases/(default)/documents";
await fetch("http://127.0.0.1:8080/emulator/v1/projects/demo-supplement/databases/(default)/documents", { method: "DELETE" });
await fetch("http://127.0.0.1:9099/emulator/v1/projects/demo-supplement/accounts", { method: "DELETE" });

const enc = (x) => x === null ? { nullValue: null } : typeof x === "string" ? { stringValue: x } : typeof x === "boolean" ? { booleanValue: x }
  : typeof x === "number" ? (Number.isInteger(x) ? { integerValue: String(x) } : { doubleValue: x })
  : Array.isArray(x) ? { arrayValue: { values: x.map(enc) } } : { mapValue: { fields: Object.fromEntries(Object.entries(x).map(([k, v]) => [k, enc(v)])) } };
const put = async (path, o) => { const r = await fetch(`${DOCS}/${path}`, { method: "PATCH", headers: H, body: JSON.stringify({ fields: enc(o).mapValue.fields }) }); if (!r.ok) throw new Error(path + " " + await r.text()); };
const get = async (path) => (await fetch(`${DOCS}/${path}`, { headers: H })).json();
const count = async (path) => Number((await get(path)).fields?.count?.integerValue);
const until = async (f, want, ms = 8000) => { const end = Date.now() + ms; let v; do { v = await f(); if (v === want) return v; await new Promise((r) => setTimeout(r, 150)); } while (Date.now() < end); return v; };

let failed = 0;
const browser = await chromium.launch();
const epochDay = () => { const d = new Date(); return Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 864e5); };
const EVERY = [1, 2, 3, 4, 5, 6, 7];

async function scenario(name, fn, opts = {}) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, ...opts });
  // The headless browser always answers "denied"; behave like a phone that allowed them.
  await ctx.addInitScript(() => Object.defineProperty(Notification, "permission", { get: () => "granted" }));
  await ctx.addInitScript(() => { window.__toasts = []; document.addEventListener("DOMContentLoaded", () => {
    const t = document.querySelector("#toast"); if (t) new MutationObserver(() => window.__toasts.push(t.textContent)).observe(t, { childList: true, characterData: true, subtree: true }); }); });
  const page = await ctx.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("dialog", (d) => d.accept());
  const check = (what, ok, extra = "") => { if (!ok) failed++; console.log(`${ok ? "PASS" : "FAIL"} [${name}] ${what}${ok || extra === "" ? "" : " — " + String(extra).replace(/\s+/g, " ").slice(0, 300)}`); };
  const t = {
    page, ctx, check,
    text: async (s) => (await page.textContent(s)) || "",
    tab: (k) => page.click(`.tab-btn[data-tab='${k}']`),
    toast: (part) => page.waitForFunction((p) => window.__toasts.some((x) => x.includes(p)), part, { timeout: 8000 }).then(() => true, () => false),
    shot: async (n) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${n}.png` }); },
    async login(url = APP) {
      const email = `${name}@example.com`;
      await page.goto(url);
      await page.waitForSelector("[data-test-user]");
      await page.evaluate(([n, e]) => { document.querySelector("[data-test-user]").dataset.testUser = `${n}|${e}|${n}`; }, [name, email]);
      await page.click("[data-test-user]");
      await page.waitForSelector("#screenApp:not([hidden])");
      const r = await (await fetch("http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/projects/demo-supplement/accounts:query", { method: "POST", headers: H, body: "{}" })).json();
      return (t.uid = r.userInfo.find((u) => u.email === email).localId);
    },
    // Omega every day at lunch (2), Magnesium every day at dinner (1)
    async seed(stock = `users/${t.uid}/inventory`) {
      await put(`${stock}/omega`, { count: 10 });
      await put(`${stock}/mag`, { count: 50 });
      await put(`users/${t.uid}/items/i1`, { name: "오메가3", productId: "omega", perDose: 2, meals: ["lunch"], days: EVERY, createdDay: 1 });
      await put(`users/${t.uid}/items/i2`, { name: "마그네슘", productId: "mag", perDose: 1, meals: ["dinner"], days: EVERY, createdDay: 1 });
    }
  };
  try { await fn(t); } catch (e) { check("ran to the end", false, e.message); await t.shot("fail-" + name); }
  check("no page errors", !errors.length, errors.join(" | "));
  await ctx.close();
}

const PHOTO = "";
for (const [id, name] of [["omega", "오메가3"], ["mag", "마그네슘"], ["zinc", "아연"], ["long", "Advanced B Complex 고함량 비타민 복합체"], ["ginkgo", "은행잎"]]) await put(`products/${id}`, { name, brand: "Test", count: 60, form: "캡슐", url: "https://kr.iherb.com/pr/x/1", photo: PHOTO });
const setItem = (productId, opt, memo) => ({ productId, perDose: 1, meals: ["lunch"], memo, opt });
await put("sets/s1", { title: "조합 세트", note: "", items: [setItem("zinc", 1, "아연"), setItem("ginkgo", 2, "은행잎"), setItem("zinc", 2, "아연")] });

// 할인 코드: one live code, one finished, a year of ordinary ones to compare with
const kstDay = epochDay();
const code = (c, percent, posted, ends) => ({ code: c, percent, posted: kstDay - posted, ends: kstDay + ends, all: true, appOnly: false, closed: false, minWon: 0, title: "t", link: "https://blog.naver.com/b/" + c });
await put("config/promo", { codes: [code("LIVE30", 30, 3, 1), code("GONE40", 28, 20, -10), ...[60, 90, 120, 150, 180].map((d, i) => code("OLD" + i, 20, d, 5 - d))] });

const all = [
  ["basics", async ({ page, check, text, tab, login, seed, shot, uid, ...t }) => {
    const me = await login(); await seed();
    await page.waitForSelector("[data-take='ex-i1']");
    check("header name and logo", (await text(".topbar h1")) === "Cho'sVitaday" && !!(await page.$(".brand-logo")));
    await page.click("[data-take='ex-i1']");
    check("taking a dose takes it out of the stock", (await until(() => count(`users/${me}/inventory/omega`), 8)) === 8);
    await page.click("[data-undo='ex-i1']");
    check("undo puts it back", (await until(() => count(`users/${me}/inventory/omega`), 10)) === 10);
    for (const k of ["rotation", "extras", "inventory", "me", "today"]) { await tab(k); check(`${k} tab opens`, await page.isVisible(`[data-panel='${k}']`)); }
    await page.goBack();
    check("back key returns to the tab before", await page.isVisible("[data-panel='me']"));
  }],
  ["adding", async ({ page, check, text, tab, login, seed, shot }) => {
    const me = await login(); await seed();
    await put(`users/${me}/inventory/zinc`, { count: 42 });
    await tab("extras"); await page.click("[data-extras-view='add']");
    await page.waitForSelector("[data-stock-add='zinc']");
    check("products on hand are offered, ones already taken are not", (await text("#stockOffers")).includes("재고 42개") && !(await page.$("[data-stock-add='omega']")));
    await page.click("[data-stock-add='zinc']");
    check("lunch and the stock are filled in", (await page.inputValue("#fStock")) === "42" && (await text(".meal-chip.on")) === "점심");
    await page.click("#itemForm [type=submit]");
    await page.waitForFunction(() => document.querySelectorAll("#extrasList .item").length === 3);
    check("saved to 나의 영양제", (await text("#extrasList")).includes("아연"));
    const items = async () => ((await get(`users/${me}/items?pageSize=50`)).documents || []).length;
    await page.click("[data-extras-view='add']"); await page.click("#extraAdd");
    await page.click("[data-pick-product='zinc']");
    check("picking a product already taken opens its edit sheet", (await text("#sheetTitle")) === "추가 영양제 수정");
    await page.click("#sheetBody [data-close-sheet]");
    await page.click("#extraAdd"); await page.click("[data-pick-product='ginkgo']");
    await page.evaluate(() => { const f = document.querySelector("#itemForm"); f.requestSubmit(); f.requestSubmit(); });
    await page.waitForFunction(() => document.querySelectorAll("#extrasList .item").length === 4);
    await page.waitForTimeout(500);
    check("a double tap on save adds it once", (await items()) === 4, await items());
    await page.click("#extrasList .item:has-text('은행잎') [data-edit-item] >> nth=0"); await page.click("[data-delete-item]");
    await page.waitForFunction(() => document.querySelectorAll("#extrasList .item").length === 3);
    await shot("mine");
    await page.click("[data-extras-view='add']");
    await page.click("#setOffers summary");
    await page.click("[data-set-choose='s1'][data-opt='2'] .opt-box-head");
    await page.click("[data-set-use='s1']");
    await page.waitForSelector("#setAddForm");
    check("a picked combination is checked, minus what is already taken", (await page.$$eval("#setAddForm [data-set-pick]", (l) => l.map((c) => +c.checked).join(""))) === "010");
  }],
  ["notice", async ({ page, check, tab, toast, login, seed, shot }) => {
    const me = await login(); await seed();
    await page.waitForSelector("[data-take='ex-i1']");
    await page.goto(`${APP}&take=lunch&day=${epochDay() - 1}`);
    check("yesterday's notification doesn't mark today", await toast("지난 날짜") && !!(await page.waitForSelector("[data-take='ex-i1']")));
    await page.goto(`${APP}&take=lunch&day=${epochDay()}`);
    check("먹었어요 marks that meal and says so", await toast("점심 영양제 1개를 먹은 걸로"));
    check("only that meal", !!(await page.$("[data-undo='ex-i1']")) && !!(await page.$("[data-take='ex-i2']")));
    check("stock moved", (await until(() => count(`users/${me}/inventory/omega`), 8)) === 8);
    check("the address is cleaned", !page.url().includes("take="), page.url());
    await shot("notice");
    await page.goto(`${APP}&take=lunch&day=${epochDay()}`);
    check("tapping again changes nothing", await toast("이미 다 챙겼어요") && (await count(`users/${me}/inventory/omega`)) === 8);
    const say = (data) => page.evaluate((d) => navigator.serviceWorker.dispatchEvent(new MessageEvent("message", { data: d })), data);
    await tab("inventory");
    await say({ type: "notification", take: { meal: "dinner", day: epochDay() } });
    check("works while the app is already open", (await until(() => count(`users/${me}/inventory/mag`), 49)) === 49 && await page.isVisible("[data-panel='today']"));
    await say({ type: "notification", tab: "low" });
    check("a stock notice opens 곧 떨어지는 제품", await page.isVisible("[data-me-fold='low'] .me-body"));
  }],
  ["family", async ({ page, check, toast, login, seed }) => {
    const me = await login();
    await put("families/f1", { name: "우리집", members: [me], names: {}, createdBy: me, code: "ABCDEF" });
    await seed("families/f1/inventory");
    await page.waitForSelector("[data-take='ex-i1']");
    await page.goto(`${APP}&take=lunch&day=${epochDay()}`);
    check("먹었어요 takes from the Family stock", await toast("먹은 걸로") && (await until(() => count("families/f1/inventory/omega"), 8)) === 8);
    check("and not from a personal one", Number.isNaN(await count(`users/${me}/inventory/omega`)));
  }],
  ["promo", async ({ page, ctx, check, text, tab, toast, login, seed, shot }) => {
    await login(); await seed();
    await page.waitForSelector("[data-take='ex-i1']");
    const url = await page.getAttribute(".item-pic .iherb-link", "href");
    check("iHerb links carry the live code", url === "https://kr.iherb.com/pr/x/1?pcode=LIVE30", url);
    await page.waitForFunction(() => document.querySelector("#promoToday").textContent.includes("곧 살 제품 1개"));
    const t = await text("#promoToday");
    check("오늘 shows the code in one slim line", t.includes("LIVE30") && t.includes("제품마다 최대 30%") && t.includes("오늘 밤에 끝날 수 있어요") && await page.evaluate(() => document.querySelector("#promoToday").offsetHeight < 110), t);
    await ctx.grantPermissions(["clipboard-read", "clipboard-write"]).catch(() => {});
    await page.click("#promoToday [data-promo-copy]");
    check("and copies it from there", await toast("LIVE30 코드를 복사했어요"));
    await shot("promo-today");
    await page.setViewportSize({ width: 318, height: 760 });
    check("오늘 fits at 120% zoom", await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await shot("promo-today-318");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.click("#promoGo"); await page.waitForSelector(".promo-card", { state: "visible" });
    check("tapping it opens the list of what to buy", await page.isVisible("#promoSoon .promo-row"));
    const s = await text("#promoCard");
    check("shown as a per-product ceiling, never as a flat discount", s.includes("제품마다 다름 · 최대 30%") && s.includes("적용 안 되는 제품도 많아요") && s.includes("없으면 위 코드를 복사해서 넣으세요") && !s.includes("GONE40"), s);
    check("compares with the past year and warns it is ending", s.includes("최근 1년 중 가장 높아요") && s.includes("오늘 밤에 끝날 수 있어요"), s);
    check("lists what runs out within a month", (await page.$$("#promoSoon .promo-row")).length === 1 && (await text("#promoSoon")).includes("오메가3") && (await text("#promoSoon")).includes("5일 치"), await text("#promoSoon"));
    await page.click("#promoCard [data-promo-copy]");
    check("the code can be copied", await toast("LIVE30 코드를 복사했어요"));
    await shot("promo");
    await page.setViewportSize({ width: 318, height: 760 });
    check("fits at 120% zoom", await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }],
  ["trip", async ({ page, check, text, tab, login, seed, shot, toast }) => {
    const me = await login(); await seed();
    await page.waitForSelector("[data-take='ex-i1']");
    await tab("inventory"); await page.click("#tripOpen");
    await page.waitForFunction(() => document.querySelector("#tripList").textContent.includes("충분"));
    // tomorrow + 3 more days: omega 8 (10 in stock, 2 taken today first), magnesium 4
    let s = await text("#tripList");
    check("counts for 4 days", s.includes("4일 치") && /오메가38개/.test(s) && /마그네슘4개/.test(s) && s.includes("충분"), s);
    const iso = (d) => new Date((epochDay() + d) * 864e5).toISOString().slice(0, 10);
    await page.fill("#tripEnd", iso(7));
    s = await text("#tripList");
    check("a longer trip shows what is missing", s.includes("7일 치") && s.includes("6개 부족") && s.includes("1가지 모자라요"), s);
    await page.click("[data-trip-pack='mag']");
    check("packed items are crossed off", !!(await page.$(".trip-row.packed")));
    await shot("trip");
    await fetch(`${DOCS}/users/${me}/inventory/omega`, { method: "DELETE", headers: H }); await fetch(`${DOCS}/users/${me}/inventory/mag`, { method: "DELETE", headers: H });
    check("no stock on record is not called enough", (await until(async () => (await text("#tripList")).includes("재고 미등록 2가지"), true)) === true);
    await seed();
    await page.fill("#tripStart", iso(9));
    check("moving the start past the end keeps a valid trip", (await page.inputValue("#tripEnd")) >= iso(9) && !!(await page.$(".trip-row")));
    await page.fill("#tripEnd", iso(200));
    check("too long is explained", (await text("#tripList")).includes("60일까지"));
    await page.fill("#tripEnd", iso(2));
    check("an end before the start is explained", (await text("#tripList")).includes("뒤로 골라주세요"));
  }],
  ["abroad", async ({ page, check, text, tab, login, toast, shot }) => {
    const me = await login();
    const setting = async (k) => { const f = (await get(`users/${me}/meta/settings`)).fields?.[k]; return f && Object.values(f)[0]; };
    check("the phone's zone is saved at first sign-in", (await until(() => setting("tz"), "Europe/Paris")) === "Europe/Paris");
    check("the header says whose time it is", (await text("#zoneLabel")) === "파리 시간 기준", await text("#zoneLabel"));
    check("without announcing it", !(await page.evaluate(() => window.__toasts.some((x) => x.includes("기준으로")))));
    await put(`users/${me}/meta/settings`, { tz: "Asia/Seoul" }); // as if last opened at home
    await page.waitForTimeout(500);
    await page.evaluate(() => { localStorage.setItem("notify", "1"); localStorage.setItem("push", "x"); document.dispatchEvent(new Event("visibilitychange")); });
    check("opening it in Paris moves the reminders and says so", await toast("파리 (UTC+") && (await setting("tz")) === "Europe/Paris");
    await tab("me");
    await page.click("[data-me-fold='times'] summary"); await page.click("[data-me-fold='notify'] summary");
    check("복용 시간 shows the zone in use", (await text("#tzLine")).includes("파리"));
    check("defaults: no second reminder, stock notice on", (await text("[data-again].on")) === "안 함" && await page.isChecked("#lowAlert"));
    await page.click("[data-again='60']");
    check("다시 알림 is saved", (await until(() => setting("remindAgain"), "60")) === "60" && (await text("[data-again].on")) === "1시간 뒤");
    check("할인 코드 알림 is off until asked for", !(await page.isChecked("#promoAlert")));
    await page.click("#promoAlert");
    check("and can be turned on", (await until(() => setting("promoAlert"), true)) === true);
    await page.click("#lowAlert");
    check("stock notice can be turned off", (await until(() => setting("lowAlert"), false)) === false);
    await page.locator("[data-me-fold='notify']").scrollIntoViewIfNeeded();
    await shot("notify");
  }, { timezoneId: "Europe/Paris" }],
  // 318px is a normal phone with the browser zoomed to 120%.
  // A 384px phone whose browser is zoomed: the page gets 384/zoom px, the window still says 384.
  ...[["80", 480], ["120", 320], ["100", 384]].map(([label, width]) => ["zoom" + label, async ({ page, check, tab, login, seed, shot }) => {
    await page.addInitScript(() => { for (const [o, k] of [[window, "outerWidth"], [screen, "width"]]) Object.defineProperty(o, k, { get: () => 384, configurable: true }); });
    await page.setViewportSize({ width, height: Math.round(width * 2.1) });
    await login(); await seed();
    const m = await page.evaluate(() => ({ logo: document.querySelector(".brand-logo").getBoundingClientRect().width / innerWidth, narrow: document.documentElement.classList.contains("narrow") }));
    check(`browser at ${label}%: the logo takes the same share of the screen as at 100%`, Math.abs(m.logo - 58 / 384) < 0.002 && !m.narrow, JSON.stringify(m));
    const spill = () => page.evaluate(() => [...document.querySelectorAll("body *")].filter((e) => { const r = e.getBoundingClientRect(); return r.width && e.checkVisibility() && (r.right > innerWidth + 1 || r.left < -1); }).map((e) => e.id || e.className).slice(0, 5));
    for (const t of ["today", "rotation", "extras", "inventory", "me"]) { await tab(t); const x = await spill(); check(`browser at ${label}%: nothing spills over: ${t}`, x.length === 0, x.join()); }
    await tab("inventory"); await shot("zoom" + label);
    await page.click("#tripOpen"); await page.waitForSelector(".sheet");
    await page.evaluate(() => Promise.all(document.querySelector(".sheet").getAnimations().map((a) => a.finished))); // it slides in
    const s = await page.evaluate(() => { const r = document.querySelector(".sheet").getBoundingClientRect(); return { top: r.top, bottom: r.bottom, h: innerHeight }; });
    check(`browser at ${label}%: a sheet fits the screen`, s.top >= 0 && s.bottom <= s.h + 1, JSON.stringify(s));
  }, { userAgent: "Mozilla/5.0 (Linux; Android 16) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36" }]),
  ["narrow", async ({ page, check, tab, login, seed, shot }) => {
    const me = await login(); await seed();
    await put(`users/${me}/items/i3`, { name: "Advanced B Complex 고함량 비타민 복합체", productId: "long", perDose: 1, meals: ["morning"], days: EVERY, createdDay: 1 });
    await put(`users/${me}/inventory/long`, { count: 321 });
    await page.waitForSelector("[data-take='ex-i3']");
    await page.waitForFunction(() => document.querySelector("#todayList").textContent.includes("재고 321"));
    for (const width of [318, 360, 383]) {
      await page.setViewportSize({ width, height: 760 });
      await page.waitForFunction((n) => document.documentElement.classList.contains("narrow") === n, width <= 350); // set by the resize event
      const m = await page.evaluate(() => {
        const name = document.querySelector(".brand-name span:last-child"), item = document.querySelector("[data-take='ex-i3']").closest(".item");
        return { oneLine: name.getClientRects().length === 1 && name.offsetHeight < parseFloat(getComputedStyle(name).fontSize) * 1.6,
          clear: name.getBoundingClientRect().right <= document.querySelector(".top-right").getBoundingClientRect().left,
          fits: document.documentElement.scrollWidth <= innerWidth, h: item.offsetHeight, name: item.querySelector(".item-name").offsetWidth,
          beside: item.querySelector(".item-actions").getBoundingClientRect().top < item.querySelector(".item-meta").getBoundingClientRect().bottom };
      });
      check(`${width}px: the name stays on one line, nothing overflows, cards stay compact`, m.oneLine && m.clear && m.fits && m.h < 125 && m.name >= 190 && m.beside, JSON.stringify(m));
      await shot("narrow-" + width);
      for (const k of ["rotation", "extras", "inventory", "me"]) { await tab(k); check(`${width}px: ${k} fits`, await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)); }
      await tab("today");
    }
  }, { timezoneId: "Asia/Seoul" }],
  // The names from a real morning, at a common phone width: each on one line.
  ["names", async ({ page, check, login, seed, shot }) => {
    const me = await login(); await seed();
    const names = ["Advanced B Complex", "NMN 프로 1000", "완전 활성 엽산 800", "비타민D3 + K2(MK-7)", "Brocco-Glutathione"];
    for (const [i, name] of names.entries()) { await put(`users/${me}/items/n${i}`, { name, productId: "n" + i, perDose: 1 + (i === 1), meals: ["morning"], days: EVERY, createdDay: 1 }); await put(`users/${me}/inventory/n${i}`, { count: i === 1 ? 10 : 321 }); }
    await page.setViewportSize({ width: 384, height: 830 });
    await page.waitForSelector("[data-take='ex-n4']");
    await page.waitForFunction(() => (document.querySelector("#todayList").textContent.match(/재고 321/g) || []).length === 4);
    const rows = await page.evaluate(() => [...document.querySelectorAll(".item.dose")].map((i) => { const n = i.querySelector(".item-name"); return { t: n.textContent, lines: Math.round(n.offsetHeight / (parseFloat(getComputedStyle(n).fontSize) * 1.3)), h: i.offsetHeight }; }));
    check("each name on one line, cards under 100px", rows.length === 7 && rows.every((r) => r.lines === 1 && r.h < 100), JSON.stringify(rows));
    await page.click("[data-take='ex-n0']"); await page.waitForSelector("[data-undo='ex-n0']");
    await shot("names");
  }, { timezoneId: "Asia/Seoul" }],
  ["health", async ({ page, check, text, login, seed }) => {
    const me = await login(HEALTH); await seed();
    await page.click("[data-ci-cond='4']");
    check("check-in is saved", (await until(async () => (await get(`users/${me}/checkins/${epochDay()}`)).fields?.condition?.integerValue, "4")) === "4");
    await page.waitForFunction(() => document.querySelector("#todaySupp").textContent.includes("0/2"));
    await page.click(".tab-btn[data-tab='supps']"); await page.click("[data-dose='ex-i1']");
    check("a dose checked here moves the same stock", (await until(() => count(`users/${me}/inventory/omega`), 8)) === 8);
  }]
];
const only = process.argv[2];
await Promise.all(all.filter(([n]) => !only || n === only).map((a) => scenario(...a)));
await browser.close();
console.log(failed ? `${failed} FAILED` : "all passed");
process.exit(failed ? 1 : 0);

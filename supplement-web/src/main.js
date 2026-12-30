import {
  collection, doc, onSnapshot, query, where, setDoc, updateDoc, deleteDoc, getDocs, getDoc, arrayUnion, arrayRemove,
  serverTimestamp, increment, writeBatch, deleteField, runTransaction
} from "firebase/firestore";
import {
  initFirebase, isConfigured, useEmulator, watchAuth, signInWithGoogle, signInTestUser, logOut, db, callFunction
} from "./firebase.js";
import { parseIherbLinks, findUnsupportedLinks, iherbSearchUrl, describeAmount, isIherbUrl } from "./iherb.js";
import { compressPhoto, isSafePhoto } from "./photo.js";
import { vapidPublicKey } from "./config.js";
import { parseShot, photoRect, matchProduct } from "./shot.js";
import { zoneLabel, zoneName } from "./tz.js";
import { packList, MAX_TRIP_DAYS } from "./travel.js";
import { againMinutes } from "./reminders.js";
import { currentPromo, promoGrade, GRADE_TEXT, endText, endNote, withPromo } from "./promo.js";
import { mealOfKey, dayStats, dayLevel, streak, weekRates, productConsistency, monthGrid } from "./history.js";
import {
  defaultPlan, validPlan, methodIndexOf, nextCycle, dailyUse, remaining, cycleStatus, itemsFromPicks, defaultPicks,
  slotOptions, baseSlots, baseItemsFromPicks, defaultBasePicks, planProductIds, pastPicks, mealPlanOf, itemsFromMealPlan, perDose
} from "./rotation.js";
import {
  dayEntries, dailyUseAll, daysLeft, productsInUse, cyclePace, MEALS, mealTimes, mealLabel, extraMeal, extraMeals, extraAmount, autoTakeList
} from "./schedule.js";

const DAY_LABELS = ["월", "화", "수", "목", "금", "토", "일"];
const CAPSULE_PAIRS = [
  ["#2F6F4F", "#DDEAE1"], ["#A5701F", "#F3E5CB"], ["#A24632", "#F2DFD8"],
  ["#3E5C8A", "#DDE6F2"], ["#7A4E8C", "#EADFF0"]
];
const state = {
  user: null,
  sets: [],
  adminUids: null,
  products: [],
  items: [],
  itemsLoaded: false,
  inventory: {},
  inventoryLoaded: false,
  logs: {},
  plan: null,
  planLoaded: false,
  cycle: null,
  cycleLoaded: false,
  promos: [],
  tab: "today",
  productQuery: ""
};
let unsubs = [];

const $ = (sel) => document.querySelector(sel);

function esc(v) {
  return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function pad2(n) { return (n < 10 ? "0" : "") + n; }
function fmtTime(mins) { return pad2(Math.floor(mins / 60)) + ":" + pad2(mins % 60); }
function epochDay(d = new Date()) { return Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000); }
function isoDowOfEpochDay(day) { const g = new Date(day * 86400000).getUTCDay(); return g === 0 ? 7 : g; }
function hashColor(name) {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return CAPSULE_PAIRS[h % CAPSULE_PAIRS.length];
}
function isAdmin() { return !!(state.user && state.adminUids && state.adminUids.includes(state.user.uid)); }
function productById(id) { return state.products.find((p) => p.id === id) || null; }
function promoNow() { return currentPromo(state.promos, epochDay()); }
function safeIherbUrl(url, name) {
  // Every iHerb link in the app carries today's promo code, so the cart already has it.
  return withPromo(isIherbUrl(url) ? new URL(url).href : iherbSearchUrl(name), promoNow());
}
function photoFor(item) {
  const p = item.productId ? productById(item.productId) : null;
  if (p && isSafePhoto(p.photo)) return p.photo;
  return isSafePhoto(item.photo) ? item.photo : null;
}
function thumbHtml(name, photo, cls = "thumb") {
  if (photo) return `<img class="${cls}" alt="" src="${photo}">`;
  const c = hashColor(name || "?");
  return `<div class="${cls} capsule-wrap"><div class="capsule"><span style="background:${c[0]}"></span><span style="background:${c[1]}"></span></div></div>`;
}

let toastTimer;
function toast(msg) {
  const el = $("#toast");
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 2600);
}
function fail(e) {
  console.error(e);
  const code = e && e.code ? e.code : "";
  if (code === "permission-denied") toast("권한이 없어요. 관리자만 할 수 있는 작업이에요.");
  else if (code === "unavailable") toast("인터넷 연결을 확인해주세요. 연결되면 자동으로 저장돼요.");
  else toast("문제가 생겼어요: " + (e && e.message ? e.message : "알 수 없는 오류"));
}

// ---------- screens ----------
function showScreen(name) {
  for (const id of ["screenSetup", "screenLogin", "screenApp"]) $("#" + id).hidden = id !== name;
}

function renderLogin() {
  const ua = navigator.userAgent || "";
  const inApp = /KAKAOTALK|NAVER\(inapp|Instagram|FBAN|FBAV|Line\//i.test(ua);
  $("#inAppWarning").hidden = !inApp;
  $("#emulatorLogin").hidden = !useEmulator;
}

// ---------- today ----------
// One list for the day: the running cycle, the base set (4번) and extra supplements.
// "완료" takes the dose out of 재고; undo puts it back.
const KIND_TAG = { cycle: "사이클", base: "사이클 4", extra: "추가" };
// Older data says "4번 사이클"; show every base set as 사이클 4 like the others (사이클 1-1 ...).
function baseTitle(t) { return !t || /^4번( 사이클)?$/.test(t.trim()) ? "사이클 4" : t; }

function invCount(pid) {
  const v = state.inventory[pid];
  return typeof v === "number" ? v : null;
}

function currentCycleTitle() {
  const cy = state.cycle;
  if (!cy) return "";
  const planned = state.plan ? state.plan.methods.find((x) => x.id === cy.methodId) : null;
  return planned ? planned.title : cy.title;
}

function todayEntries() {
  const day = epochDay();
  return dayEntries({ cycle: state.cycle, extras: state.items, day, times: mealTimes(state.settings) })
    .map((e) => ({ ...e, status: state.logs[day + "_" + e.key] || "PENDING" }));
}

function entryName(e) {
  const p = e.productId ? productById(e.productId) : null;
  if (p) return p.name;
  const it = e.itemId ? state.items.find((x) => x.id === e.itemId) : null;
  return (it && it.name) || e.label || "이름 없음";
}

// Every dose is counted in 개 (softgel, veggie capsule, tablet ... all the same to the eye).
function unitOf() { return "개"; }
function unitize(text) {
  return String(text || "").replace(/(베지\s?캡슐|비건\s?캡슐|베지캡|소프트젤|캡슐|타블렛|정|구미|츄어블|로젠지|포)/g, "개");
}

function fmtNum(n) { return Number.isInteger(n) ? String(n) : n.toFixed(1); }

function renderHeader() {
  const d = new Date();
  $("#todayLabel").textContent = `${d.getFullYear()}년 ${d.getMonth() + 1}월 ${d.getDate()}일 · ${"일월화수목금토"[d.getDay()]}요일`;
  const zone = deviceTimeZone();
  $("#zoneLabel").textContent = zone ? `${zoneName(zone)} 시간 기준` : "";
  const list = todayEntries();
  const done = list.filter((e) => e.status === "TAKEN").length;
  const rate = list.length ? done / list.length : 0;
  const c = 2 * Math.PI * 24;
  $("#ringProgress").setAttribute("stroke-dasharray", c.toFixed(1));
  $("#ringProgress").setAttribute("stroke-dashoffset", (c * (1 - rate)).toFixed(1));
  $("#ringPct").textContent = Math.round(rate * 100) + "%";
}

function renderToday() {
  const list = todayEntries();
  const box = $("#todayList");
  if (!list.length) {
    box.innerHTML = `<div class="empty"><strong>오늘 먹을 영양제가 없어요.</strong>
      <span>유산균 사이클을 시작하거나 추가 영양제를 등록하면 여기에 모아서 보여드려요.</span>
      <div class="empty-actions"><button type="button" class="btn-small primary" data-goto="rotation">유산균 사이클</button><button type="button" class="btn-small" data-goto="extras">추가 영양제</button></div></div>`;
    return;
  }
  const code = state.cycle ? cycleCode(state.cycle) : "";
  const use = familyUse();
  const pendingAll = list.filter((e) => e.status === "PENDING").length;
  let html = pendingAll
    ? `<button type="button" class="btn-primary wide take-all" data-take-all>전체 복용 완료 <span>${pendingAll}개</span></button>`
    : `<div class="all-done">오늘 영양제를 다 챙겼어요 ✓</div>`;
  for (const sec of MEALS) {
    const g = list.filter((e) => e.meal === sec.key);
    if (!g.length) continue;
    const done = g.filter((e) => e.status !== "PENDING").length;
    const secBtn = done < g.length ? `<button type="button" class="sec-take" data-take-section="${sec.key}">${sec.label} 모두 완료</button>` : "";
    html += `<section class="section"><div class="section-head"><span class="label">${sec.label}</span><span class="time">${fmtTime(g[0].minutes)}</span><span class="count">${done}/${g.length}</span>${secBtn}</div>`;
    for (const e of g) {
      const p = e.productId ? productById(e.productId) : null;
      const it = e.itemId ? state.items.find((x) => x.id === e.itemId) : null;
      const name = entryName(e);
      const photo = p && isSafePhoto(p.photo) ? p.photo : (it ? photoFor(it) : null);
      const left = e.productId ? invCount(e.productId) : null;
      const dl = left === null ? null : daysLeft(Math.max(0, left), use[e.productId]);
      const tag = e.kind === "cycle" ? `사이클 ${code}` : KIND_TAG[e.kind];
      const memo = it && it.memo ? it.memo : "";
      const when = memo || "식후"; // the section above already says which meal
      const stock = left === null ? "" : `<span class="chip ${dl !== null && dl < 10 ? "low" : "stock"}">재고 ${Math.max(0, left)}</span>`;
      let actions;
      if (e.status === "TAKEN") actions = `<button class="chip taken" data-undo="${esc(e.key)}" title="되돌리기">완료 ✓</button>`;
      else if (e.status === "SKIPPED") actions = `<button class="chip skipped" data-undo="${esc(e.key)}" title="되돌리기">건너뜀</button>`;
      else actions = `<div class="item-actions"><button class="btn-take" data-take="${esc(e.key)}">완료</button><button class="btn-skip" data-skip="${esc(e.key)}">건너뛰기</button></div>`;
      html += `<div class="item dose${e.status !== "PENDING" ? " done" : ""}">
        <div class="item-pic">${thumbHtml(name, photo)}${p ? iherbLinkFor(p.id) : ""}</div>
        <div class="item-body">
          <span class="item-name">${esc(name)}</span>
          <span class="item-meta"><span>${esc(when)} <strong>${fmtNum(e.amount)}${esc(unitOf(e.productId))}</strong></span>${stock}${e.kind === "extra" ? "" : `<span class="chip kind ${e.kind}">${esc(tag)}</span>`}</span>
        </div>
        ${actions}
      </div>`;
    }
    html += `</section>`;
  }
  box.innerHTML = html;
}

function logData(day, e, status, extra = {}) {
  return {
    day, key: e.key, kind: e.kind, productId: e.productId || null, name: entryName(e), amount: e.amount, status, at: serverTimestamp(),
    ...(e.kind === "cycle" && state.cycle ? { cycleCode: cycleCode(state.cycle), cycleTitle: currentCycleTitle() } : {}),
    ...extra
  };
}

// Marks one or more of today's doses in a single write, moving stock with them.
async function setStatuses(keys, status) {
  const uid = state.user.uid;
  const day = epochDay();
  const entries = todayEntries().filter((x) => keys.includes(x.key));
  if (!entries.length) return;
  try {
    const batch = writeBatch(db);
    const change = {};
    const add = (pid, n) => { if (pid) change[pid] = (change[pid] || 0) + n; };
    for (const e of entries) {
      const prev = state.logs[day + "_" + e.key];
      const logRef = doc(db, "users", uid, "logs", `${day}_${e.key}`);
      if (status === null) {
        batch.delete(logRef);
        if (prev === "TAKEN") add(e.productId, e.amount);
      } else {
        batch.set(logRef, logData(day, e, status));
        if (status === "TAKEN" && prev !== "TAKEN") add(e.productId, -e.amount);
        if (status !== "TAKEN" && prev === "TAKEN") add(e.productId, e.amount);
      }
    }
    for (const [pid, n] of Object.entries(change)) {
      if (n) batch.set(invDoc(pid), { count: increment(n), updatedAt: serverTimestamp() }, { merge: true });
    }
    await batch.commit();
    historyState.loadedAt = 0;
    if (entries.length > 1 && status === "TAKEN") toast(`${entries.length}개를 완료했어요.`);
    return true;
  } catch (err) { fail(err); return false; }
}
function setStatus(key, status) { return setStatuses([key], status); }

// Opened from a notification: "먹었어요" marks that meal, a stock notice opens 곧 떨어지는 제품.
// Waits until everything a dose touches (schedule, logs, names, whose stock) has loaded.
let fromNotification = null;
function readNotificationLink() {
  const q = new URLSearchParams(location.search);
  if (!q.has("take") && !q.has("tab")) return;
  fromNotification = { take: q.has("take") ? { meal: q.get("take"), day: Number(q.get("day")) } : null, tab: q.get("tab") || "" };
  q.delete("take"); q.delete("day"); q.delete("tab");
  history.replaceState(history.state, "", location.pathname + (q.toString() ? "?" + q : ""));
}
async function runFromNotification() {
  if (!fromNotification || !state.user) return;
  if (!state.itemsLoaded || !state.cycleLoaded || !state.logsLoaded || !state.familyLoaded || !state.inventoryLoaded || !state.products.length || !state.settings) return;
  const { take, tab } = fromNotification;
  fromNotification = null;
  if (tab === "low") {
    switchTab("me");
    const d = document.querySelector("[data-me-fold='low']");
    if (d) { d.open = true; d.scrollIntoView({ block: "start" }); }
    return;
  }
  if (tab === "promo") { switchTab("inventory"); return; }
  if (!take || !MEALS.some((m) => m.key === take.meal)) return;
  switchTab("today");
  const label = mealLabel(take.meal);
  // Yesterday's notification must not mark today's doses.
  if (take.day !== epochDay()) { toast(`지난 날짜의 ${label} 알림이에요. 오늘 것은 여기서 눌러주세요.`); return; }
  const n = todayEntries().filter((e) => e.status === "PENDING" && e.meal === take.meal).length;
  if (!n) { toast(`${label} 영양제는 이미 다 챙겼어요.`); return; }
  if (await takePending(take.meal)) toast(`${label} 영양제 ${n}개를 먹은 걸로 표시했어요.`);
}

function takePending(sectionKey) {
  const keys = todayEntries()
    .filter((e) => e.status === "PENDING" && (!sectionKey || e.meal === sectionKey))
    .map((e) => e.key);
  return keys.length ? setStatuses(keys, "TAKEN") : false;
}

// ---------- 자동모드 ----------
// Once a day has passed, doses nobody tapped count as taken and come out of stock.
// Runs when the app is open (there is no server); a day missed is caught up on next open.
const AUTO_MAX_DAYS = 30;
function settingsRef() { return doc(db, "users", state.user.uid, "meta", "settings"); }

// Background reminders are timed on the server in the time zone saved here. Keep it in step
// with the phone, so a trip abroad moves 아침·점심·저녁 to local time as soon as the app is opened.
function deviceTimeZone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch { return ""; }
}
// Checked when the app opens and each time it comes back to the screen (not on every
// settings update, so two phones in different zones don't keep overwriting each other).
let tzWriting = false, tzChecked = false;
function syncTimeZone() {
  if (!state.user || !state.settings || tzWriting) return;
  const tz = deviceTimeZone();
  if (!tz || tz === state.settings.tz) return;
  const moved = !!state.settings.tz;
  tzWriting = true;
  setDoc(settingsRef(), { tz, updatedAt: serverTimestamp() }, { merge: true })
    .then(() => { if (moved) toast(`알림 시간을 ${zoneLabel(tz)} 기준으로 맞췄어요.`); })
    .catch((e) => console.warn(e))
    .finally(() => { tzWriting = false; });
}

function renderAutoToggle() {
  const on = !!(state.settings && state.settings.autoMode);
  const b = $("#autoToggle");
  b.classList.toggle("on", on);
  b.setAttribute("aria-pressed", on);
  $("#autoState").textContent = on ? "켜짐" : "꺼짐";
}

function openAutoSheet() {
  const on = !!(state.settings && state.settings.autoMode);
  openSheet("자동모드", `
    <p class="mc-note">자동모드를 켜면, 하루가 지났을 때 <strong>완료나 건너뛰기를 누르지 않은 영양제를 모두 먹은 걸로</strong> 처리하고 재고에서 빼요.</p>
    <ul class="auto-points">
      <li>매번 완료를 누르지 않아도 재고가 맞게 줄어들어요.</li>
      <li>안 먹은 날은 그날 안에 <strong>건너뛰기</strong>를 눌러 두세요. 건너뛴 건 빼지 않아요.</li>
      <li>앱을 열 때 처리돼요. 며칠 만에 열어도 그동안 지난 날을 한꺼번에 처리해요(최대 ${AUTO_MAX_DAYS}일).</li>
      <li>켠 날(오늘)부터 적용돼요. 지난 날은 건드리지 않아요.</li>
    </ul>
    <div class="sheet-actions"><button type="button" class="btn-primary wide" id="autoSet" data-on="${on ? "0" : "1"}">${on ? "자동모드 끄기" : "자동모드 켜기"}</button></div>`);
}

async function setAutoMode(on) {
  const today = epochDay();
  try {
    await setDoc(settingsRef(), on
      ? { autoMode: true, autoSince: today, autoDoneThrough: today - 1, updatedAt: serverTimestamp() }
      : { autoMode: false, updatedAt: serverTimestamp() }, { merge: true });
    closeSheet();
    toast(on ? "자동모드를 켰어요. 내일부터 어제 것을 자동으로 처리해요." : "자동모드를 껐어요.");
  } catch (e) { fail(e); }
}

let autoRunning = false;
async function runAutoFill() {
  const st = state.settings;
  if (autoRunning || !state.user || !st || !st.autoMode || !state.familyLoaded || !state.inventoryLoaded || !state.cycleLoaded || !state.itemsLoaded || !state.logsLoaded) return;
  const toDay = epochDay() - 1;
  const doneThrough = typeof st.autoDoneThrough === "number" ? st.autoDoneThrough : toDay;
  if (doneThrough >= toDay) return;
  autoRunning = true;
  const uid = state.user.uid;
  const fromDay = Math.max(doneThrough + 1, typeof st.autoSince === "number" ? st.autoSince : toDay, toDay - AUTO_MAX_DAYS + 1);
  try {
    const snap = await getDocs(query(collection(db, "users", uid, "logs"), where("day", ">=", fromDay)));
    if (!state.user || state.user.uid !== uid) return;
    const logged = new Set(snap.docs.map((d) => d.id));
    const list = autoTakeList({ cycle: state.cycle, extras: state.items, fromDay, toDay, logged });
    let added = 0;
    await runTransaction(db, async (tx) => {
      // Read the marker inside the transaction so two open devices never both deduct.
      const cur = await tx.get(settingsRef());
      const c = cur.exists() ? cur.data() : {};
      if (!c.autoMode || (typeof c.autoDoneThrough === "number" && c.autoDoneThrough >= toDay)) { added = 0; return; }
      const change = {};
      for (const { day, entry } of list) {
        tx.set(doc(db, "users", uid, "logs", `${day}_${entry.key}`), logData(day, entry, "TAKEN", { auto: true }));
        if (entry.productId) change[entry.productId] = (change[entry.productId] || 0) - entry.amount;
      }
      for (const [pid, n] of Object.entries(change)) {
        tx.set(invDoc(pid), { count: increment(n), updatedAt: serverTimestamp() }, { merge: true });
      }
      tx.set(settingsRef(), { autoDoneThrough: toDay, updatedAt: serverTimestamp() }, { merge: true });
      added = list.length;
    });
    if (added) {
      historyState.loadedAt = 0;
      toast(`자동모드: 지난 ${toDay - fromDay + 1}일 동안 안 누른 ${added}개를 먹은 걸로 처리했어요.`);
    }
  } catch (e) {
    if (state.user && state.user.uid === uid) fail(e);
  } finally {
    autoRunning = false;
  }
}

function cycleProgress(cycle, today) {
  const items = cycle.items || [];
  const main = items.find((it) => it.meal === "lunch" && it.productId) || items.find((it) => it.productId) || null;
  if (!main) return { day: today - cycle.startDay + 1, main: null, daysLeft: null };
  const pid = main.productId;
  const mine = dailyUseAll({ cycle, extras: state.items })[pid] || 0;
  const p = productById(pid);
  const pace = cyclePace({
    mode: (state.settings && state.settings.cyclePace) || "stock",
    startDay: cycle.startDay, today, count: invCount(pid), bottle: p && p.count,
    myUse: mine, familyUse: familyUse()[pid] || mine
  });
  return { ...pace, main };
}

async function setCyclePace(mode) {
  try {
    await setDoc(settingsRef(), { cyclePace: mode, updatedAt: serverTimestamp() }, { merge: true });
    toast(mode === "fixed" ? "1인 기준: 한 사람이 한 통 먹는 기간으로 사이클을 계산해요." : "재고 기준: 통이 빌 때까지로 사이클을 계산해요.");
  } catch (e) { fail(e); }
}

// ---------- products ----------
function renderProducts() {
  const admin = isAdmin();
  const q = state.productQuery.trim().toLowerCase();
  const list = state.products.filter((p) => !q || (p.name + " " + (p.brand || "")).toLowerCase().includes(q));
  const box = $("#productGrid");
  if (!state.products.length) {
    box.innerHTML = admin
      ? `<div class="empty"><strong>공용 제품 목록이 비어 있어요.</strong><br><span>위의 "아이허브 링크로 추가"를 눌러 링크를 붙여넣으면 한 번에 추가돼요.</span></div>`
      : `<div class="empty"><strong>아직 등록된 제품이 없어요.</strong><br><span>관리자가 제품을 추가하면 여기에 보여요. 그 전에는 + 버튼으로 내 스케줄에 직접 추가할 수 있어요.</span></div>`;
    return;
  }
  if (!list.length) {
    box.innerHTML = `<div class="empty">"${esc(state.productQuery)}"에 맞는 제품이 없어요.</div>`;
    return;
  }
  const card = (p) => {
    const mine = state.items.some((it) => it.productId === p.id);
    return `<article class="pcard">
      ${thumbHtml(p.name, isSafePhoto(p.photo) ? p.photo : null, "pphoto")}
      <div class="pbody">
        ${p.brand ? `<div class="pbrand">${esc(p.brand)}</div>` : ""}
        <div class="pname">${esc(p.name)}</div>
        <div class="pmeta">${esc(describeAmount(p))}</div>
        <div class="pactions">
          ${mine ? `<span class="chip taken">추가 영양제에 있음</span>` : `<button class="btn-small primary" data-adopt="${esc(p.id)}">추가 영양제로 담기</button>`}
          <a class="iherb-link" href="${esc(safeIherbUrl(p.url, p.name))}" target="_blank" rel="noopener">아이허브</a>
          ${admin ? `<button class="btn-small" data-edit-product="${esc(p.id)}">수정</button>` : ""}
        </div>
      </div>
    </article>`;
  };
  // 유산균 사이클 products by cycle (1, 2, 3 and the 4번 base set), then everything else.
  const plan = state.plan || defaultPlan();
  const groups = plan.methods.map((m, i) => ({
    key: `m${i}`, label: `사이클 ${i + 1}`, sub: m.title !== `사이클 ${i + 1}` ? m.title : m.subtitle || "",
    ids: new Set([...m.lunch, ...m.dinner].flatMap((s) => slotOptions(s).flat()))
  }));
  groups.push({ key: "base", label: baseTitle(plan.base?.title), sub: plan.base?.subtitle || "",
    ids: new Set(baseSlots(plan).flatMap((s) => slotOptions(s).flat())) });
  const placed = new Set();
  const sections = groups.map((g) => {
    const ps = list.filter((p) => g.ids.has(p.id) && !placed.has(p.id));
    ps.forEach((p) => placed.add(p.id));
    return { ...g, ps };
  });
  const rest = list.filter((p) => !placed.has(p.id));
  const searching = !!q;
  const fold = (key, head, ps) => ps.length
    ? `<details class="pgroup" ${searching ? `data-fold="${esc(key)}" open` : foldAttrs(key)}>
        <summary class="pgroup-head">${head}<span class="chip">${ps.length}</span><span class="fold-icon" aria-hidden="true"></span></summary>
        <div class="pgrid">${ps.map(card).join("")}</div></details>`
    : "";
  const cycleHtml = sections.map((g) => fold(`pg:${g.key}`, `<strong>${esc(g.label)}</strong>${g.sub ? `<span class="mc-sub">${esc(g.sub)}</span>` : ""}`, g.ps)).join("");
  box.innerHTML = (cycleHtml ? `<h3 class="sub-head">유산균 사이클 제품</h3>${cycleHtml}` : "")
    + (rest.length ? `<h3 class="sub-head">그 외 제품</h3>${fold("pg:rest", `<strong>추가 영양제용</strong>`, rest)}` : "");
}

// ---------- probiotic cycles ----------
// The admin defines cycle types in config/rotation; each person runs their own
// cycle (users/{uid}/meta/cycle), started on the day they confirm it.
function productLabel(p) { return (p.brand ? p.brand + " " : "") + p.name; }
function fmtDay(day) { const d = new Date(day * 86400000); return `${d.getUTCMonth() + 1}월 ${d.getUTCDate()}일`; }
function cycleCode(cycle) {
  const idx = state.plan ? methodIndexOf(state.plan, cycle) : (cycle.methodIndex || 0);
  return `${idx + 1}-${cycle.round || 1}`;
}

function iherbLinkFor(pid) {
  const p = productById(pid);
  return p ? `<a class="iherb-link" href="${esc(safeIherbUrl(p.url, productLabel(p)))}" target="_blank" rel="noopener">아이허브</a>` : "";
}

function productRow(pid, right = "") {
  const p = productById(pid);
  const name = p ? p.name : "삭제된 제품";
  return `<div class="cy-prod">${thumbHtml(name, p && isSafePhoto(p.photo) ? p.photo : null, "opt-photo")}
    <span class="opt-text">${p && p.brand ? `<span class="opt-brand">${esc(p.brand)}</span>` : ""}<span class="opt-name">${esc(name)}</span></span>${right}</div>`;
}

// One option card: a single product, or a set of products taken together.
function optionInner(ids) {
  const prods = ids.map((id) => productById(id));
  if (prods.length === 1) {
    const p = prods[0];
    const name = p ? p.name : "삭제된 제품";
    return `${thumbHtml(name, p && isSafePhoto(p.photo) ? p.photo : null, "opt-photo")}
      <span class="opt-text">${p && p.brand ? `<span class="opt-brand">${esc(p.brand)}</span>` : ""}<span class="opt-name">${esc(name)}</span></span>`;
  }
  return `<span class="set-photos">${prods.map((p) => thumbHtml(p ? p.name : "?", p && isSafePhoto(p.photo) ? p.photo : null, "opt-photo")).join("")}</span>
    <span class="opt-text"><span class="opt-brand">${prods.length}개 세트</span>${prods.map((p) => `<span class="opt-name">${esc(p ? productLabel(p) : "삭제된 제품")}</span>`).join("")}</span>`;
}

function slotHtml(slot) {
  const opts = slotOptions(slot).filter((ids) => ids.some((id) => productById(id)));
  const choose = opts.length > 1;
  const cards = opts.length
    ? opts.map((ids) => {
        const p = productById(ids[0]);
        const href = ids.length === 1 && p ? safeIherbUrl(p.url, productLabel(p)) : null;
        return href
          ? `<a class="opt" href="${esc(href)}" target="_blank" rel="noopener">${optionInner(ids)}</a>`
          : `<div class="opt${ids.length > 1 ? " set" : ""}">${optionInner(ids)}</div>`;
      }).join("")
    : `<span class="opt-missing">연결된 제품이 없어요${isAdmin() ? " — 사이클 구성 편집에서 골라주세요" : ""}</span>`;
  return `<div class="slot">
    <div class="slot-head"><span class="slot-label">${esc(slot.label)}</span>${choose ? `<span class="chip pick">${opts.length}개 중 택1</span>` : ""}<span class="slot-amount">${esc(unitize(slot.amount))}</span></div>
    <div class="opts${choose ? " scroll" : ""}">${cards}</div>
  </div>`;
}

// Everything a person takes now: the rotating cycle plus the base set ("4번").
function allItems(cycle) {
  return [...(cycle.items || []), ...((cycle.base && cycle.base.items) || [])];
}

const MEAL_NAMES = { lunch: "점심", dinner: "저녁" };

function itemRows(items, use) {
  return items.map((it) => {
    const raw = invCount(it.productId);
    const left = raw === null ? null : Math.max(0, raw);
    const dl = left === null ? null : daysLeft(left, use[it.productId]);
    const low = dl !== null && dl < LOW_DAYS;
    return `<div class="cy-item"><div class="cy-label">${esc(it.label)}<span class="slot-amount">${esc(unitize(it.amount))}</span></div>
      ${productRow(it.productId, `<span class="cy-right">${left === null ? "" : `<span class="cy-left${low ? " low" : ""}">재고 ${left}개</span>`}${iherbLinkFor(it.productId)}</span>`)}</div>`;
  }).join("");
}

function mealSections(items, use, stock, today) {
  return MEALS.map(({ key, label }) => {
    const list = items.filter((it) => it.meal === key);
    return list.length ? `<div class="meal"><div class="meal-head">${label} 먹고</div>${itemRows(list, use)}</div>` : "";
  }).join("") || `<p class="mc-note">없음</p>`;
}

function renderRotation() {
  const plan = state.plan;
  const cycle = state.cycle;
  const admin = isAdmin();
  $("#rotEdit").hidden = !(admin && plan);
  const loaded = state.planLoaded && state.cycleLoaded;
  $("#rotEmpty").hidden = !loaded || !!cycle;
  $("#rotContent").hidden = !loaded || !cycle;
  if (!loaded) return;
  if (!cycle) {
    const canStart = !!plan || admin;
    $("#rotStart").hidden = !canStart;
    $("#rotEmptyText").textContent = canStart
      ? "사이클과 사이클 4(기본 구성)를 고르면 오늘부터 시작돼요."
      : "관리자가 아직 사이클 구성을 만들지 않았어요.";
    return;
  }
  const today = epochDay();
  const st = cycleProgress(cycle, today);
  const use = familyUse();
  const mainName = st.main ? (productById(st.main.productId)?.name || st.main.label) : "";
  const paceMode = (state.settings && state.settings.cyclePace) || "stock";
  let ending = "";
  if (st.mode === "fixed") {
    ending = st.daysLeft <= 0
      ? `<div class="cy-alert">1인 기준 ${st.length}일이 지났어요. 다음 사이클을 시작하세요.</div>`
      : `<p class="mc-note">1인 기준 ${st.length}일 사이클 · ${st.day}일째 · 약 ${st.daysLeft}일 남았어요<br>${fmtDay(st.endDay)}에 다음 사이클로 넘어가요</p>`;
    if (st.short > 0 && st.daysLeft > 0) {
      ending += `<div class="cy-alert warn">${st.shared ? "Family가 같이 먹어서 " : ""}끝까지 먹으려면 ${esc(mainName)} ${st.short}개(약 ${st.bottlesNeeded}통)가 더 필요해요.
        <button type="button" class="btn-small primary" data-restock="${esc(st.main.productId)}">새 통 추가</button></div>`;
    }
  } else if (st.daysLeft !== null) {
    ending = st.daysLeft <= 0
      ? `<div class="cy-alert">${esc(mainName)}이(가) 다 떨어졌어요. 다음 사이클을 시작하세요.</div>`
      : `<p class="mc-note">${esc(mainName)} 기준 약 ${st.daysLeft}일 남았어요${state.family ? " (Family 같이 먹는 양 포함)" : ""}<br>${fmtDay(st.endDay)}쯤 다음 사이클로 넘어가요</p>`;
  }
  ending += `<div class="pace-row"><span class="mini">사이클 기간</span>
    <div class="seg" role="group" aria-label="사이클 기간"><button type="button" class="${paceMode === "stock" ? "on" : ""}" data-pace="stock">재고 기준</button><button type="button" class="${paceMode === "fixed" ? "on" : ""}" data-pace="fixed">1인 기준</button></div></div>`;
  const base = cycle.base;
  const planned = plan ? plan.methods.find((x) => x.id === cycle.methodId) : null;
  const cur = planned ? { title: planned.title, subtitle: planned.subtitle } : { title: cycle.title, subtitle: cycle.subtitle };
  $("#rotNow").innerHTML = `<div class="month-card now">
    <div class="mc-when">지금 사이클 <span class="chip code">${esc(cycleCode(cycle))}</span><span class="cy-days">${fmtDay(cycle.startDay)} 시작 · ${st.day}일째</span></div>
    <div class="mc-title">${esc(cur.title)}${cur.subtitle ? ` <span class="mc-sub">${esc(cur.subtitle)}</span>` : ""}</div>
    ${ending}
    ${mealSections(cycle.items || [], use, cycle.stock, today)}
    <div class="cy-actions"><button class="btn-small" data-restock="" type="button">새 통 추가</button><button class="btn-small" id="cyStock" type="button">보유 개수 수정</button><button class="btn-small" data-meal-edit="cycle" type="button">먹는 방법</button>
      ${plan ? `<button class="btn-small primary" id="cyNext" type="button">다음 사이클 시작</button>` : ""}</div>
  </div>
  ${base && (base.items || []).length ? `<div class="month-card base">
    <div class="mc-when">계속 먹는 기본 구성 <span class="cy-days">${fmtDay(base.startDay)}부터 · ${today - base.startDay + 1}일째</span></div>
    <div class="mc-title">${esc(baseTitle(base.title))}${base.subtitle ? ` <span class="mc-sub">${esc(base.subtitle)}</span>` : ""}</div>
    ${mealSections(base.items, use, cycle.stock, today)}
    <div class="cy-actions"><button class="btn-small" data-restock="" type="button">새 통 추가</button><button class="btn-small" data-meal-edit="base" type="button">먹는 방법</button></div>
  </div>` : ""}`;
  if (plan) {
    const n = nextCycle(plan, cycle);
    const m = plan.methods[n.methodIndex];
    $("#rotNext").innerHTML = `<div class="month-card">
      <div class="mc-when">다음 사이클 미리보기 <span class="chip code">${n.methodIndex + 1}-${n.round}</span></div>
      <div class="mc-title">${esc(m.title)}${m.subtitle ? ` <span class="mc-sub">${esc(m.subtitle)}</span>` : ""}</div>
      ${["lunch", "dinner"].map((meal) => m[meal].length ? `<div class="meal"><div class="meal-head">${MEAL_NAMES[meal]} 먹고</div>${m[meal].map(slotHtml).join("")}</div>` : "").join("")}
      ${base ? `<p class="mc-note">사이클 4는 그대로 계속 먹어요.</p>` : ""}
    </div>`;
  } else {
    $("#rotNext").innerHTML = "";
  }
}

// ----- 먹는 방법 (per person): which meals and how many, for the cycle or the 4번 set -----
let mealEdit = null;

function mealEditSource(part) {
  const c = state.cycle;
  return part === "base"
    ? { items: (c.base && c.base.items) || [], def: c.base && c.base.itemsDefault }
    : { items: c.items || [], def: c.itemsDefault };
}

function openMealEdit(part) {
  if (!state.cycle) return;
  const src = mealEditSource(part);
  const slots = mealEditSlots(part);
  const slotIdx = (pid) => slots.findIndex((s) => slotOptions(s).some((ids) => ids.includes(pid)));
  const sameSlot = (a, b) => a === b || (slotIdx(a) !== -1 && slotIdx(a) === slotIdx(b));
  // What I take now, then products of the default I dropped (빠짐), then — for 사이클 4 —
  // any slot of the plan I left out when starting, so everything can be put back.
  const rows = mealPlanOf(src.items).map((r) => ({ ...r, meals: [...r.meals], skip: false }));
  for (const d of mealPlanOf(src.def || [])) {
    if (!rows.some((r) => sameSlot(r.productId, d.productId))) rows.push({ ...d, meals: [...d.meals], skip: true });
  }
  if (part === "base") {
    slots.forEach((slot) => {
      const opts = slotOptions(slot);
      if (!opts.length || rows.some((r) => opts.some((ids) => ids.includes(r.productId)))) return;
      rows.push({ productId: opts[0][0], label: slot.label || "", amount: slot.amount || "1개", dose: perDose(slot.amount),
        meals: slot.meals && slot.meals.length ? [...slot.meals] : ["lunch"], skip: true });
    });
  }
  // A slot with several single-product options (칼마부티르산 / 트리부티린): pick one right here.
  rows.forEach((r) => {
    const i = slotIdx(r.productId);
    const opts = i === -1 ? [] : slotOptions(slots[i]);
    r.choices = opts.length > 1 && opts.every((ids) => ids.length === 1) ? opts.map((ids) => ids[0]) : null;
  });
  mealEdit = { part, rows };
  openSheet(part === "base" ? "사이클 4 먹는 방법" : "사이클 먹는 방법", `<div id="mealEdit"></div>`);
  renderMealEdit();
}

function mealEditSlots(part) {
  const plan = state.plan;
  if (!plan) return [];
  if (part === "base") return baseSlots(plan);
  const m = plan.methods.find((x) => x.id === state.cycle.methodId);
  return m ? [...m.lunch, ...m.dinner] : [];
}

function renderMealEdit() {
  const box = $("#mealEdit");
  if (!box || !mealEdit) return;
  const src = mealEditSource(mealEdit.part);
  box.innerHTML = `<p class="hint">제품마다 언제, 한 번에 몇 개씩 먹을지 정해요. <strong>나만</strong> 바뀌고 다른 사람은 관리자 기본값 그대로예요.</p>
    ${mealEdit.rows.map((r, i) => `<div class="set-edit-row${r.skip ? " skipped" : ""}">
      <div class="set-line">${productRow(r.productId)}<button type="button" class="btn-small${r.skip ? " primary" : ""}" data-me-skip="${i}">${r.skip ? "다시 넣기" : "빼기"}</button></div>
      ${r.choices ? `<div class="me-choices"><span class="mini">${esc(r.label || "고르기")}</span>${r.choices.map((pid) => {
        const p = productById(pid);
        return `<button type="button" class="set-meal ${pid === r.productId ? "on" : ""}" data-me-pick="${i}" data-pid="${esc(pid)}" aria-pressed="${pid === r.productId}">${esc(p ? p.name : pid)}</button>`;
      }).join("")}</div>` : ""}
      ${r.skip ? `<p class="mc-note">안 먹어요 — 오늘 탭·재고·알림에서 빠져요.</p>` : `<div class="set-edit-fields">
        <div class="meal-pick small">${MEALS.map((m) => `<button type="button" class="set-meal ${r.meals.includes(m.key) ? "on" : ""}" data-me-meal="${i}" data-meal="${m.key}" aria-pressed="${r.meals.includes(m.key)}">${m.label}</button>`).join("")}</div>
        <label class="mini">한 번에 <input type="number" min="0.5" step="0.5" inputmode="decimal" data-me-dose="${i}" value="${esc(r.dose)}"> ${esc(unitize((r.amount || "").replace(/\d+(?:\.\d+)?/, "").trim()) || "개")}</label>
      </div>`}
    </div>`).join("")}
    <div class="me-quick">
      <button type="button" class="btn-small" data-me-all="dinner">전부 저녁 한 번으로</button>
      <button type="button" class="btn-small" data-me-all="lunch">전부 점심 한 번으로</button>
      ${src.def ? `<button type="button" class="btn-small" data-me-reset>기본값으로 되돌리기</button>` : ""}
    </div>
    <div class="sheet-actions"><button type="button" class="btn-secondary" data-close-sheet>취소</button><button type="button" class="btn-primary" id="mealEditSave">저장</button></div>`;
}

function handleMealEditClick(e) {
  if (!mealEdit) return false;
  const t = e.target.closest("[data-me-meal],[data-me-all],[data-me-reset],[data-me-skip],[data-me-pick],#mealEditSave");
  if (!t) return false;
  if (t.dataset.mePick) {
    const r = mealEdit.rows[parseInt(t.dataset.mePick, 10)];
    r.productId = t.dataset.pid;
    renderMealEdit();
  } else if (t.dataset.meSkip) {
    const r = mealEdit.rows[parseInt(t.dataset.meSkip, 10)];
    r.skip = !r.skip;
    renderMealEdit();
  } else if (t.dataset.meMeal) {
    const r = mealEdit.rows[parseInt(t.dataset.meMeal, 10)];
    const on = r.meals.includes(t.dataset.meal);
    if (on && r.meals.length === 1) { toast("끼니를 하나 이상 골라주세요. 안 먹을 거면 사이클 설정에서 빼주세요."); return true; }
    r.meals = on ? r.meals.filter((m) => m !== t.dataset.meal) : [...r.meals, t.dataset.meal];
    renderMealEdit();
  } else if (t.dataset.meAll) {
    mealEdit.rows.forEach((r) => { if (!r.skip) r.meals = [t.dataset.meAll]; });
    renderMealEdit();
  } else if ("meReset" in t.dataset) {
    const src = mealEditSource(mealEdit.part);
    const keepChoices = new Map(mealEdit.rows.map((r) => [r.productId, r.choices]));
    mealEdit.rows = mealPlanOf(src.def).map((r) => ({ ...r, meals: [...r.meals], skip: false, choices: keepChoices.get(r.productId) || mealEdit.rows.find((x) => x.choices && x.choices.includes(r.productId))?.choices || null }));
    renderMealEdit();
    toast("기본값으로 돌려놨어요. 저장을 눌러야 적용돼요.");
  } else if (t.id === "mealEditSave") saveMealEdit();
  return true;
}

function handleMealEditInput(t) {
  if (!mealEdit || !t.dataset || t.dataset.meDose === undefined) return false;
  mealEdit.rows[parseInt(t.dataset.meDose, 10)].dose = parseFloat(t.value) || 1;
  return true;
}

async function saveMealEdit() {
  const c = state.cycle;
  const kept = mealEdit.rows.filter((r) => !r.skip);
  if (mealEdit.part === "cycle" && !kept.length) { toast("유산균 사이클 제품은 하나 이상 남겨주세요."); return; }
  const items = itemsFromMealPlan(kept);
  const ref = doc(db, "users", state.user.uid, "meta", "cycle");
  try {
    if (mealEdit.part === "base") {
      await updateDoc(ref, { "base.items": items, "base.itemsDefault": c.base.itemsDefault || c.base.items, updatedAt: serverTimestamp() });
    } else {
      await updateDoc(ref, { items, itemsDefault: c.itemsDefault || c.items, updatedAt: serverTimestamp() });
    }
    closeSheet();
    toast("먹는 방법을 바꿨어요. 오늘 탭과 재고 계산에 바로 반영돼요.");
  } catch (e) { fail(e); }
}

// ----- start / next cycle sheet -----
// The base set is chosen only when starting (or for an older cycle that has none).
let setup = null;

function openCycleSetup(methodIndex) {
  setup = {
    step: methodIndex === undefined ? 1 : 2, methodIndex, picks: null, stock: {},
    withBase: !state.cycle || !state.cycle.base
  };
  if (setup.step === 2) preparePicks();
  openSheet(state.cycle ? "다음 사이클 시작" : "나의 사이클 추가하기", `<div id="cycleSetup"></div>`);
  renderCycleSetup();
}

function preparePicks() {
  // Products eaten in an earlier round of this cycle type get a badge, and are not pre-picked.
  setup.past = pastPicks(state.plan, state.cycle, setup.methodIndex);
  const prevIds = (state.cycle?.items || []).map((it) => it.productId).filter((id) => !setup.past.has(id));
  setup.picks = defaultPicks(state.plan.methods[setup.methodIndex], prevIds);
  if (setup.withBase) Object.assign(setup.picks, defaultBasePicks(baseSlots(state.plan)));
}

function stockDefault(pid) {
  if (setup.stock[pid] !== undefined) return setup.stock[pid];
  const have = invCount(pid);
  if (have !== null) return Math.max(0, have);
  const p = productById(pid);
  return p && p.count ? p.count : 30;
}

function slotForKey(key) {
  const [part, i] = key.split(":");
  const idx = parseInt(i, 10);
  return part === "base" ? baseSlots(state.plan)[idx] : state.plan.methods[setup.methodIndex][part][idx];
}

function slotPicker(slot, key) {
  const cur = setup.picks[key];
  const opts = slotOptions(slot);
  const multi = opts.length > 1;
  const excluded = cur === null;
  const meals = key.startsWith("base:") ? (slot.meals && slot.meals.length ? slot.meals : ["lunch"]) : null;
  const past = !key.startsWith("base:") && multi && setup.past ? setup.past : new Map();
  let eatenCount = 0;
  const optBtns = opts.map((ids, oi) => {
    const ok = ids.every((id) => productById(id));
    const codes = [...new Set(ids.flatMap((id) => past.get(id) || []))];
    if (codes.length) eatenCount++;
    return `<button type="button" class="opt pickable${ids.length > 1 ? " set" : ""}${cur === oi ? " on" : ""}${codes.length ? " eaten" : ""}" data-cy-pick="${key}" data-opt="${oi}"${ok ? "" : " disabled"} aria-pressed="${cur === oi}">
      ${codes.length ? `<span class="chip eaten-badge">${esc(codes.join(", "))}에 먹음</span>` : ""}
      ${optionInner(ids)}<span class="tick" aria-hidden="true"></span></button>`;
  }).join("");
  return `<div class="slot cy-slot${excluded ? " excluded" : ""}${multi && cur === "" ? " need" : ""}" data-slot="${key}">
    <div class="slot-head"><span class="slot-label">${esc(slot.label)}</span>${multi && !excluded ? `<span class="chip pick">${opts.length}개 중 택1</span>` : ""}
      ${meals ? `<span class="chip meals">${meals.map((m) => MEAL_NAMES[m]).join("·")}</span>` : ""}<span class="slot-amount">${esc(unitize(slot.amount))}</span>
      <button type="button" class="link-btn" data-cy-exclude="${key}">${excluded ? "다시 넣기" : "빼기"}</button></div>
    ${!excluded && eatenCount ? `<p class="mc-note eaten-note">지난번에 먹은 건 표시해뒀어요. ${eatenCount < opts.length ? "이번엔 다른 걸 골라보세요." : "모두 한 번씩 먹었어요."}</p>` : ""}
    ${excluded ? `<p class="mc-note">안 먹어요</p>` : `<div class="opts">${optBtns}</div>`}
  </div>`;
}

function renderCycleSetup(keepScroll = true) {
  const box = $("#cycleSetup");
  if (!box || !setup) return;
  const sheet = $(".sheet");
  const scroll = keepScroll ? sheet.scrollTop : 0;
  const plan = state.plan;
  if (setup.step === 1) {
    box.innerHTML = `<p class="hint">어떤 사이클로 시작할까요? 1 → 2 → 3 순서로 돌아가요.${setup.withBase ? " 다음 화면에서 계속 먹을 사이클 4(기본 구성)도 함께 정해요." : ""}</p>` +
      plan.methods.map((m, i) => {
        const ids = [...new Set([...m.lunch, ...m.dinner].flatMap((s) => slotOptions(s).flat()))].slice(0, 8);
        const parts = ["lunch", "dinner"].filter((meal) => m[meal].length).map((meal) => `${MEAL_NAMES[meal]}: ${m[meal].map((s) => esc(s.label)).join(", ")}`);
        return `<button type="button" class="cy-choice" data-cy-method="${i}">
          <span class="cy-choice-head"><span class="chip code">${i + 1}</span><strong>${esc(m.title)}</strong><span class="mc-sub">${esc(m.subtitle || "")}</span></span>
          <span class="cy-thumbs">${ids.map((id) => { const p = productById(id); return thumbHtml(p ? p.name : "?", p && isSafePhoto(p.photo) ? p.photo : null, "cy-thumb"); }).join("")}</span>
          <span class="mc-note">${parts.join("<br>")}</span>
        </button>`;
      }).join("");
    sheet.scrollTop = 0;
    return;
  }
  const m = plan.methods[setup.methodIndex];
  const slots = baseSlots(plan);
  const cycleItems = itemsFromPicks(m, setup.picks);
  const baseItems = setup.withBase ? baseItemsFromPicks(slots, setup.picks) : [];
  const pids = [...new Set([...cycleItems, ...baseItems].map((it) => it.productId))];
  const use = dailyUse([...cycleItems, ...baseItems]);
  box.innerHTML = `<div class="cy-setup-head"><span class="chip code">${setup.methodIndex + 1}</span><strong>${esc(m.title)}</strong><span class="mc-sub">${esc(m.subtitle || "")}</span>
      <button type="button" class="link-btn" data-cy-back>다른 사이클 고르기</button></div>
    ${["lunch", "dinner"].map((meal) => m[meal].length ? `<div class="meal"><div class="meal-head">${MEAL_NAMES[meal]} 먹고</div>${m[meal].map((s, i) => slotPicker(s, `${meal}:${i}`)).join("")}</div>` : "").join("")}
    ${setup.withBase && slots.length ? `<div class="base-block">
      <div class="cy-setup-head"><span class="chip code">4</span><strong>${esc(baseTitle(plan.base.title))}</strong><span class="mc-sub">${esc(plan.base.subtitle || "")}</span></div>
      <p class="hint">지금 한 번만 정하면 사이클이 바뀌어도 계속 먹어요.</p>
      ${slots.map((s, i) => slotPicker(s, `base:${i}`)).join("")}
    </div>` : (state.cycle && state.cycle.base ? `<p class="mc-note">사이클 4는 지금처럼 계속 먹어요.</p>` : "")}
    <div class="meal"><div class="meal-head">지금 가지고 있는 개수</div>
      <p class="hint">이미 먹고 있던 제품은 남은 개수로 고쳐주세요. 새 통이면 그대로 두면 돼요.</p>
      ${pids.map((pid) => `<div class="cy-stock">${productRow(pid)}
        <label class="cy-stock-in"><input type="number" min="0" inputmode="numeric" data-cy-stock="${esc(pid)}" value="${esc(stockDefault(pid))}" aria-label="보유 개수"><span>개<br>하루 ${use[pid]}개</span></label></div>`).join("")
        || `<p class="mc-note">고른 제품이 없어요.</p>`}
    </div>
    <div class="sheet-actions"><button type="button" class="btn-secondary" data-close-sheet>취소</button>
      <button type="button" class="btn-primary" id="cyConfirm">${state.cycle ? "사이클 확정" : "시작하기"} — 오늘(${fmtDay(epochDay())})부터</button></div>`;
  sheet.scrollTop = scroll;
}

function handleSetupClick(e) {
  if (!setup || !e.target.closest("#cycleSetup")) return false;
  const t = e.target.closest("[data-cy-method],[data-cy-back],[data-cy-pick],[data-cy-exclude]");
  if (!t) return false;
  if (t.dataset.cyMethod !== undefined) {
    setup.methodIndex = parseInt(t.dataset.cyMethod, 10);
    setup.step = 2;
    setup.stock = {};
    preparePicks();
    renderCycleSetup(false);
  } else if ("cyBack" in t.dataset) {
    setup.step = 1;
    renderCycleSetup(false);
  } else if (t.dataset.cyPick) {
    setup.picks[t.dataset.cyPick] = parseInt(t.dataset.opt, 10);
    renderCycleSetup();
  } else if (t.dataset.cyExclude) {
    const key = t.dataset.cyExclude;
    if (setup.picks[key] === null) {
      setup.picks[key] = slotOptions(slotForKey(key)).length === 1 ? 0 : "";
    } else {
      setup.picks[key] = null;
    }
    renderCycleSetup();
  }
  return true;
}

async function confirmCycle() {
  const plan = state.plan;
  const m = plan.methods[setup.methodIndex];
  const missing = Object.keys(setup.picks).find((k) => setup.picks[k] === "");
  if (missing) {
    toast("택1 칸에서 제품을 골라주세요. 안 드실 거면 '빼기'를 누르세요.");
    const el = document.querySelector(`[data-slot="${missing}"]`);
    if (el) el.scrollIntoView({ block: "center", behavior: "smooth" });
    return;
  }
  const items = itemsFromPicks(m, setup.picks);
  if (!items.length) { toast("사이클 제품을 최소 한 가지는 골라주세요."); return; }
  const today = epochDay();
  const prev = state.cycle;
  const base = setup.withBase
    ? { title: baseTitle(plan.base?.title), subtitle: plan.base?.subtitle || "", startDay: today, items: baseItemsFromPicks(baseSlots(plan), setup.picks) }
    : prev.base;
  const stock = {};
  for (const pid of new Set([...items, ...(setup.withBase ? base.items : [])].map((it) => it.productId))) {
    stock[pid] = Math.max(0, parseInt(stockDefault(pid), 10) || 0);
  }
  let round = 1;
  if (prev) {
    const prevIdx = methodIndexOf(plan, prev);
    round = setup.methodIndex <= prevIdx ? (prev.round || 1) + 1 : (prev.round || 1);
  }
  const history = prev
    ? [...(prev.history || []).slice(-23), {
      methodId: prev.methodId, title: prev.title, round: prev.round || 1, startDay: prev.startDay, endDay: today,
      productIds: [...new Set((prev.items || []).map((it) => it.productId).filter(Boolean))]
    }]
    : [];
  try {
    const uid = state.user.uid;
    const batch = writeBatch(db);
    batch.set(doc(db, "users", uid, "meta", "cycle"), {
      methodId: m.id, methodIndex: setup.methodIndex, title: m.title, subtitle: m.subtitle || "",
      round, startDay: today, items, base: base || null, history, updatedAt: serverTimestamp()
    });
    for (const [pid, count] of Object.entries(stock)) {
      batch.set(invDoc(pid), { count, updatedAt: serverTimestamp() }, { merge: true });
    }
    await batch.commit();
    setup = null;
    closeSheet();
    toast(prev ? "다음 사이클을 시작했어요. 오늘이 1일째예요." : "시작했어요. 오늘이 1일째예요.");
  } catch (e) { fail(e); }
}

async function startFirstCycle() {
  if (!state.plan) {
    if (!isAdmin()) return;
    try {
      const plan = defaultPlan();
      await setDoc(doc(db, "config", "rotation"), { ...plan, updatedAt: serverTimestamp(), updatedBy: state.user.uid });
      state.plan = plan;
    } catch (e) { fail(e); return; }
  }
  openCycleSetup();
}

async function resetCycle() {
  if (!confirm("지금 사이클을 지우고 처음부터 다시 설정할까요?")) return;
  try {
    await deleteDoc(doc(db, "users", state.user.uid, "meta", "cycle"));
    toast("사이클을 지웠어요. + 버튼으로 다시 시작하세요.");
  } catch (e) { fail(e); }
}

// ----- admin: cycle types editor (works on a copy until "저장") -----
let draftPlan = null;

function openRotationEditor() {
  draftPlan = JSON.parse(JSON.stringify(state.plan || defaultPlan()));
  draftPlan.methods.forEach((m) => ["lunch", "dinner"].forEach((meal) => m[meal].forEach((slot) => {
    slot.options = slotOptions(slot).map((ids) => ({ ids }));
  })));
  if (!draftPlan.base) draftPlan.base = defaultPlan().base;
  draftPlan.base.slots.forEach((slot) => {
    slot.options = slotOptions(slot).map((ids) => ({ ids }));
    if (!Array.isArray(slot.meals) || !slot.meals.length) slot.meals = ["lunch"];
  });
  openSheet("사이클 구성 편집", `<div id="planEditor"></div>`);
  renderRotationEditor();
}

function renderRotationEditor() {
  const box = $("#planEditor");
  if (!box) return;
  const sheet = $(".sheet");
  const scroll = sheet.scrollTop;
  const catalog = [...state.products].sort((a, b) => productLabel(a).localeCompare(productLabel(b), "ko"));
  const optionList = catalog.map((p) => `<option value="${esc(p.id)}">${esc(productLabel(p))}</option>`).join("");
  const slotEditor = (slot, mi, meal, si) => `<div class="ps" data-m="${mi}" data-meal="${meal}" data-s="${si}">
      <div class="ps-row">
        <input data-ps="label" value="${esc(slot.label)}" placeholder="칸 이름 (예: 발효효소)" aria-label="칸 이름">
        <input data-ps="amount" class="ps-amount" value="${esc(slot.amount || "")}" placeholder="1개" aria-label="양">
        <button type="button" class="rot-del" data-ps-del aria-label="칸 삭제">✕</button>
      </div>
      ${mi === "base" ? `<div class="ps-meals">${["lunch", "dinner"].map((meal) => `<label class="check"><input type="checkbox" data-ps-meal="${meal}"${slot.meals.includes(meal) ? " checked" : ""}> ${meal === "lunch" ? "점심" : "저녁"}</label>`).join("")}</div>` : ""}
      ${slot.options.map((opt, oi) => `<div class="ps-option" data-o="${oi}">
        <span class="ps-num">${slot.options.length > 1 ? "선택지 " + (oi + 1) : "제품"}</span>
        <div class="ps-opts">${opt.ids.map((id) => {
          const p = productById(id);
          return `<span class="ps-chip${p ? "" : " gone"}">${esc(p ? productLabel(p) : "삭제된 제품")}<button type="button" data-opt-del="${esc(id)}" aria-label="빼기">✕</button></span>`;
        }).join("")}
        <select data-opt-join aria-label="같이 먹을 제품 추가"><option value="">+ 같이 먹을 제품 (세트로 묶기)</option>${optionList}</select></div>
      </div>`).join("")}
      <select data-opt-add aria-label="선택지 추가"><option value="">+ ${slot.options.length ? "다른 선택지 추가 (2개 이상이면 택1)" : "제품 추가"}</option>${optionList}</select>
    </div>`;
  box.innerHTML = `<form id="planForm">
    <p class="hint">모든 사용자가 사이클을 고를 때 보는 구성이에요. 첫 번째 점심 칸이 사이클의 주인공이라, 이 제품이 떨어지면 다음 사이클로 넘어가요. 이미 진행 중인 사이클은 그대로이고 다음 사이클부터 반영돼요.</p>
    ${draftPlan.methods.map((m, mi) => `<section class="pm" data-m="${mi}">
      <div class="pm-head"><span class="chip code">${mi + 1}</span>
        <input data-pm="title" value="${esc(m.title)}" placeholder="사이클 ${mi + 1}" aria-label="사이클 이름">
        <input data-pm="subtitle" value="${esc(m.subtitle || "")}" placeholder="설명 (예: 가든 유산균)" aria-label="설명"></div>
      ${["lunch", "dinner"].map((meal) => `<div class="pm-meal"><div class="meal-head">${meal === "lunch" ? "점심 먹고" : "저녁 먹고"}</div>
        ${m[meal].map((slot, si) => slotEditor(slot, mi, meal, si)).join("")}
        <button type="button" class="btn-small" data-slot-add="${meal}" data-m="${mi}">+ 칸 추가</button></div>`).join("")}
      ${draftPlan.methods.length > 1 ? `<button type="button" class="btn-danger-text" data-method-del="${mi}">${esc(m.title || "이 사이클")} 삭제</button>` : ""}
    </section>`).join("")}
    <button type="button" class="rot-add" data-method-add>+ 사이클 추가</button>
    <section class="pm base" data-m="base">
      <div class="pm-head"><span class="chip code">4</span>
        <input data-pb="title" value="${esc(draftPlan.base.title || "")}" placeholder="사이클 4" aria-label="기본 구성 이름">
        <input data-pb="subtitle" value="${esc(draftPlan.base.subtitle || "")}" placeholder="설명" aria-label="설명"></div>
      <p class="hint">처음 시작할 때 한 번 고르고, 사이클이 바뀌어도 계속 먹는 기본 구성이에요. 칸마다 먹는 때(점심·저녁)를 고르세요.</p>
      ${draftPlan.base.slots.map((slot, si) => slotEditor(slot, "base", "base", si)).join("")}
      <button type="button" class="btn-small" data-slot-add="base" data-m="base">+ 칸 추가</button>
    </section>
    <div class="sheet-actions"><button type="button" class="btn-secondary" data-close-sheet>취소</button>
      <button type="submit" class="btn-primary">저장 — 모든 사용자에게 적용</button></div>
  </form>`;
  sheet.scrollTop = scroll;
}

function editorTarget(el) {
  const ps = el.closest(".ps");
  const m = (ps || el.closest("[data-m]")).dataset.m;
  if (m === "base") {
    const list = draftPlan.base.slots;
    return { base: true, method: null, list, ps, slot: ps ? list[parseInt(ps.dataset.s, 10)] : null };
  }
  const mi = parseInt(m, 10);
  const method = draftPlan.methods[mi];
  const list = ps ? method[ps.dataset.meal] : null;
  return { mi, method, list, ps, slot: ps ? list[parseInt(ps.dataset.s, 10)] : null };
}

function handleEditorClick(e) {
  if (!draftPlan || !e.target.closest("#planEditor")) return false;
  const t = e.target.closest("[data-ps-del],[data-opt-del],[data-slot-add],[data-method-del],[data-method-add]");
  if (!t) return false;
  if ("methodAdd" in t.dataset) {
    const n = draftPlan.methods.length + 1;
    draftPlan.methods.push({ id: "m" + Date.now().toString(36), title: "사이클 " + n, subtitle: "", lunch: [], dinner: [] });
  } else if (t.dataset.methodDel) {
    if (!confirm("이 사이클을 삭제할까요? 저장하기 전까지는 적용되지 않아요.")) return true;
    draftPlan.methods.splice(parseInt(t.dataset.methodDel, 10), 1);
  } else if (t.dataset.slotAdd === "base") {
    draftPlan.base.slots.push({ label: "", options: [], amount: "1캡슐", meals: ["lunch"] });
  } else if (t.dataset.slotAdd) {
    const { method } = editorTarget(t);
    method[t.dataset.slotAdd].push({ label: "", options: [], amount: "1캡슐" });
  } else {
    const { list, ps, slot } = editorTarget(t);
    if ("psDel" in t.dataset) list.splice(parseInt(ps.dataset.s, 10), 1);
    else if (t.dataset.optDel) {
      const opt = slot.options[parseInt(t.closest(".ps-option").dataset.o, 10)];
      opt.ids = opt.ids.filter((id) => id !== t.dataset.optDel);
      slot.options = slot.options.filter((o) => o.ids.length);
    }
  }
  renderRotationEditor();
  return true;
}

function handleEditorChange(t) {
  if (!draftPlan || !t.closest("#planEditor")) return false;
  if (t.matches("[data-opt-add]") && t.value) {
    const { slot } = editorTarget(t);
    slot.options.push({ ids: [t.value] });
    renderRotationEditor();
    return true;
  }
  if (t.matches("[data-ps-meal]")) {
    const { slot } = editorTarget(t);
    const meal = t.dataset.psMeal;
    slot.meals = t.checked ? [...new Set([...slot.meals, meal])] : slot.meals.filter((x) => x !== meal);
    if (!slot.meals.length) { slot.meals = [meal]; t.checked = true; toast("점심이나 저녁 중 하나는 골라야 해요."); }
    return true;
  }
  if (t.matches("[data-opt-join]") && t.value) {
    const { slot } = editorTarget(t);
    const opt = slot.options[parseInt(t.closest(".ps-option").dataset.o, 10)];
    if (!opt.ids.includes(t.value)) opt.ids.push(t.value);
    renderRotationEditor();
    return true;
  }
  return false;
}

function handleEditorInput(t) {
  if (setup && t.dataset.cyStock) {
    setup.stock[t.dataset.cyStock] = Math.max(0, parseInt(t.value, 10) || 0);
    return true;
  }
  if (!draftPlan || !t.closest("#planEditor")) return false;
  if (t.dataset.pm) { editorTarget(t).method[t.dataset.pm] = t.value; return true; }
  if (t.dataset.pb) { draftPlan.base[t.dataset.pb] = t.value; return true; }
  if (t.dataset.ps) { editorTarget(t).slot[t.dataset.ps] = t.value; return true; }
  return false;
}

async function savePlan() {
  const clean = (s) => ({ label: (s.label || "").trim() || "이름 없음", options: s.options.filter((o) => o.ids.length), amount: (s.amount || "").trim() });
  const plan = {
    methods: draftPlan.methods,
    base: {
      title: (draftPlan.base.title || "").trim() || "사이클 4",
      subtitle: (draftPlan.base.subtitle || "").trim(),
      slots: draftPlan.base.slots.filter((s) => (s.label || "").trim() || s.options.length).map((s) => ({ ...clean(s), meals: s.meals }))
    }
  };
  plan.methods.forEach((m) => {
    m.title = (m.title || "").trim() || "사이클";
    ["lunch", "dinner"].forEach((meal) => {
      m[meal] = m[meal].filter((s) => (s.label || "").trim() || s.options.length)
        .map(clean);
    });
  });
  if (!validPlan(plan)) { toast("사이클이 하나 이상 있어야 해요."); return; }
  try {
    await setDoc(doc(db, "config", "rotation"), { ...plan, updatedAt: serverTimestamp(), updatedBy: state.user.uid });
    draftPlan = null;
    closeSheet();
    toast("사이클 구성을 저장했어요. 모든 사용자에게 바로 적용돼요.");
  } catch (e) { fail(e); }
}

// ---------- 재고 (inventory) ----------
// users/{uid}/inventory/{productId}.count is the real count: set when a cycle or extra
// is set up, raised by "새 통 추가", lowered by "완료" in 오늘.
const WHERE_TAG = { cycle: "유산균 사이클", base: "사이클 4", extra: "추가 영양제", family: "Family" };
const LOW_DAYS = 10;

function inventoryRows() {
  const where = productsInUse({ cycle: state.cycle, extras: state.items });
  for (const m of otherMembers()) {
    for (const pid of Object.keys((m.status && m.status.use) || {})) {
      if (!where.has(pid)) where.set(pid, new Set());
      where.get(pid).add("family");
    }
  }
  const use = familyUse();
  const rows = [];
  for (const [pid, tags] of where) {
    const count = invCount(pid);
    rows.push({ pid, tags: [...tags], count, perDay: use[pid] || 0, days: count === null ? null : daysLeft(Math.max(0, count), use[pid]) });
  }
  for (const [pid, count] of Object.entries(state.inventory)) {
    if (!where.has(pid) && count > 0) rows.push({ pid, tags: [], count, perDay: 0, days: null, ahead: true });
  }
  return rows.sort((a, b) => (a.ahead ? 1 : 0) - (b.ahead ? 1 : 0) || (a.days ?? 1e9) - (b.days ?? 1e9));
}

function renderInventory() {
  const rows = inventoryRows();
  const box = $("#invList");
  if (!rows.length) {
    box.innerHTML = `<div class="empty"><strong>재고가 비어 있어요.</strong><span>유산균 사이클을 시작하거나 추가 영양제를 등록하면 그 제품들이 여기 나와요.</span></div>`;
    return;
  }
  const inUse = rows.filter((r) => !r.ahead);
  const ahead = rows.filter((r) => r.ahead);
  const row = (r) => {
    const p = productById(r.pid);
    const low = r.days !== null && r.days < LOW_DAYS;
    const sub = r.ahead ? "미리 사둔 것 · 사이클이나 추가 영양제에 넣으면 자동으로 쓰여요"
      : r.count === null ? "개수를 아직 안 넣었어요"
      : `하루 ${fmtNum(r.perDay)}개 · ${r.days === null ? "" : r.days <= 0 ? "다 떨어졌어요" : `약 ${r.days}일 치`}`;
    return `<div class="inv-row${low ? " low" : ""}">
      ${productRow(r.pid, `<span class="inv-count">${r.count === null ? "—" : Math.max(0, r.count)}<small>개</small></span>`)}
      <div class="inv-meta">${r.tags.map((t) => `<span class="chip kind ${t}">${WHERE_TAG[t]}</span>`).join("")}<span class="inv-sub${low ? " low" : ""}">${esc(sub)}</span></div>
      <div class="inv-actions">
        ${p ? `<a class="iherb-link" href="${esc(safeIherbUrl(p.url, productLabel(p)))}" target="_blank" rel="noopener">아이허브</a>` : ""}
        <button type="button" class="btn-small inv-del" data-inv-delete="${esc(r.pid)}" aria-label="재고에서 삭제">삭제</button>
        <button type="button" class="btn-small" data-inv-edit="${esc(r.pid)}">개수 수정</button>
        <button type="button" class="btn-small primary" data-restock="${esc(r.pid)}">+ 새 통</button>
      </div>
    </div>`;
  };
  box.innerHTML = `${inUse.length ? `<h3 class="sub-head">먹고 있는 제품</h3>${inUse.map(row).join("")}` : ""}
    ${ahead.length ? `<h3 class="sub-head">미리 사둔 제품</h3>${ahead.map(row).join("")}` : ""}`;
}

// ----- new bottles bought -----
// Bottles are added on top of what's on hand. Products bought ahead (not taken yet)
// keep their count and are used once they're put into a cycle or extras.
let restock = null;

function openRestockSheet(focusPid) {
  const pids = inventoryRows().map((r) => r.pid);
  if (focusPid && !pids.includes(focusPid)) pids.unshift(focusPid);
  restock = { rows: pids.map((pid) => ({ pid, n: pid === focusPid ? 1 : 0, per: productById(pid)?.count || 30 })) };
  openSheet("새 통 추가", `<form id="restockForm"></form>`);
  renderRestock();
}

function restockLeft(pid) {
  return Math.max(0, invCount(pid) ?? 0);
}

function renderRestock() {
  const form = $("#restockForm");
  if (!form || !restock) return;
  const sheet = $(".sheet");
  const scroll = sheet.scrollTop;
  const listed = new Set(restock.rows.map((r) => r.pid));
  const others = state.products.filter((p) => !listed.has(p.id)).sort((a, b) => productLabel(a).localeCompare(productLabel(b), "ko"));
  form.innerHTML = `<p class="hint">산 만큼 통 수를 올려주세요. 지금 개수에 더해져요. 아직 안 먹는 제품을 미리 샀다면 아래에서 추가하세요.</p>
    ${restock.rows.map((r, i) => {
      const left = restockLeft(r.pid);
      return `<div class="rs-row" data-rs="${i}">${productRow(r.pid)}
        <div class="rs-ctrl">
          <div class="stepper"><button type="button" data-rs-step="-1" aria-label="한 통 빼기">−</button><span class="rs-n">${r.n}통</span><button type="button" data-rs-step="1" aria-label="한 통 더하기">+</button></div>
          <label class="rs-per">한 통 <input type="number" min="1" inputmode="numeric" data-rs-per value="${esc(r.per)}">개</label>
          <span class="rs-result">지금 ${left}개${r.n ? ` → <strong>${left + r.n * r.per}개</strong>` : ""}</span>
        </div></div>`;
    }).join("")}
    <select id="rsAdd" aria-label="다른 제품 추가"><option value="">+ 다른 제품도 샀어요</option>${others.map((p) => `<option value="${esc(p.id)}">${esc(productLabel(p))}</option>`).join("")}</select>
    <div class="sheet-actions"><button type="button" class="btn-secondary" data-close-sheet>취소</button><button type="submit" class="btn-primary">추가하기</button></div>`;
  sheet.scrollTop = scroll;
}

function handleRestockClick(e) {
  if (!restock || !e.target.closest("#restockForm")) return false;
  const t = e.target.closest("[data-rs-step]");
  if (!t) return false;
  const row = restock.rows[parseInt(t.closest(".rs-row").dataset.rs, 10)];
  row.n = Math.max(0, row.n + parseInt(t.dataset.rsStep, 10));
  renderRestock();
  return true;
}

function handleRestockChange(t) {
  if (!restock || !t.closest("#restockForm")) return false;
  if (t.id === "rsAdd" && t.value) {
    restock.rows.push({ pid: t.value, n: 1, per: productById(t.value)?.count || 30 });
    renderRestock();
    return true;
  }
  if (t.matches("[data-rs-per]")) {
    restock.rows[parseInt(t.closest(".rs-row").dataset.rs, 10)].per = Math.max(1, parseInt(t.value, 10) || 1);
    renderRestock();
    return true;
  }
  return false;
}

async function saveRestock() {
  const uid = state.user.uid;
  const batch = writeBatch(db);
  let bottles = 0;
  for (const r of restock.rows) {
    if (!r.n) continue;
    batch.set(invDoc(r.pid), { count: restockLeft(r.pid) + r.n * Math.max(1, r.per), updatedAt: serverTimestamp() }, { merge: true });
    bottles += r.n;
  }
  if (!bottles) { toast("산 통 수를 + 버튼으로 올려주세요."); return; }
  try {
    await batch.commit();
    restock = null;
    closeSheet();
    toast(`${bottles}통을 재고에 추가했어요.`);
  } catch (e) { fail(e); }
}

// ---------- 초기화 (with a warning first) ----------
function openResetSheet(kind) {
  const fam = state.family;
  const texts = {
    extras: {
      title: "추가 영양제 초기화",
      body: `등록한 추가 영양제 <strong>${state.items.length}개를 모두 지워요.</strong> 오늘 탭에서도 사라지고, 되돌릴 수 없어요.`,
      keep: "재고 개수와 지금까지의 히스토리는 그대로 남아요.",
      button: "추가 영양제 모두 지우기"
    },
    inventory: {
      title: "재고 초기화",
      body: fam
        ? `<strong>${esc(fam.name || "Family")} 재고 ${Object.keys(state.inventory).length}개 제품의 개수를 모두 지워요.</strong> Family 모두의 재고가 함께 비워지고, 되돌릴 수 없어요.`
        : `재고 <strong>${Object.keys(state.inventory).length}개 제품의 개수를 모두 지워요.</strong> 되돌릴 수 없어요.`,
      keep: "먹고 있는 제품은 목록에 남고 개수만 비워져요. 사이클·추가 영양제·히스토리는 그대로예요.",
      button: "재고 모두 지우기"
    },
    today: {
      title: "오늘 기록 초기화",
      body: "오늘 누른 <strong>완료·건너뛰기를 모두 지워요.</strong> 완료로 빠졌던 재고는 다시 채워 넣어요.",
      keep: "하나만 취소하려면 오늘 탭에서 그 항목의 \"완료 ✓\"를 누르면 돼요.",
      button: "오늘 기록 모두 지우기"
    }
  }[kind];
  openSheet(texts.title, `<div class="danger-box">
      <p class="danger-title">⚠️ 정말 초기화할까요?</p>
      <p>${texts.body}</p>
      <p class="mc-note">${texts.keep}</p>
    </div>
    <div class="sheet-actions"><button type="button" class="btn-secondary" data-close-sheet>취소</button>
      <button type="button" class="btn-danger" id="resetConfirm" data-reset="${kind}">${texts.button}</button></div>`);
}

async function runReset(kind) {
  const uid = state.user.uid;
  try {
    if (kind === "today") {
      const keys = todayEntries().filter((e) => e.status !== "PENDING").map((e) => e.key);
      closeSheet();
      if (keys.length) await setStatuses(keys, null);
      toast("오늘 기록을 초기화했어요.");
      return;
    }
    const refs = kind === "extras"
      ? state.items.map((it) => doc(db, "users", uid, "items", it.id))
      : Object.keys(state.inventory).map((pid) => invDoc(pid));
    for (let i = 0; i < refs.length; i += 400) {
      const batch = writeBatch(db);
      refs.slice(i, i + 400).forEach((r) => batch.delete(r));
      await batch.commit();
    }
    closeSheet();
    toast(kind === "extras" ? "추가 영양제를 초기화했어요." : "재고를 초기화했어요.");
  } catch (e) { fail(e); }
}

// ----- remove one product from 재고 -----
async function deleteInventory(pid) {
  const p = productById(pid);
  const name = p ? p.name : "이 제품";
  const inUse = productsInUse({ cycle: state.cycle, extras: state.items }).has(pid);
  const msg = inUse
    ? `${name}을(를) 재고에서 지울까요?\n지금 먹고 있는 제품이라 목록에는 남고, 개수만 비워져요.`
    : `${name}을(를) 재고에서 지울까요?`;
  if (!confirm(msg)) return;
  try {
    await deleteDoc(invDoc(pid));
    toast(`${name}을(를) 재고에서 지웠어요.`);
  } catch (e) { fail(e); }
}

// ----- exact counts -----
function openInventoryEdit(pids, title = "개수 수정") {
  const use = familyUse();
  openSheet(title, `<form id="stockForm">
    <p class="hint">지금 실제로 남아 있는 개수를 적어주세요.</p>
    ${pids.map((pid) => `<div class="cy-stock">${productRow(pid)}
      <label class="cy-stock-in"><input type="number" min="0" inputmode="numeric" name="${esc(pid)}" value="${esc(invCount(pid) === null ? "" : Math.max(0, invCount(pid)))}" aria-label="보유 개수"><span>개${use[pid] ? `<br>하루 ${fmtNum(use[pid])}개` : ""}</span></label></div>`).join("")}
    <div class="sheet-actions"><button type="button" class="btn-secondary" data-close-sheet>취소</button><button type="submit" class="btn-primary">저장</button></div>
  </form>`);
}

function openStockSheet() {
  openInventoryEdit([...new Set(allItems(state.cycle).map((it) => it.productId))], "보유 개수 수정");
}

async function saveStock(form) {
  const uid = state.user.uid;
  const batch = writeBatch(db);
  form.querySelectorAll("input[type=number]").forEach((inp) => {
    if (inp.value !== "") batch.set(invDoc(inp.name), { count: Math.max(0, parseInt(inp.value, 10) || 0), updatedAt: serverTimestamp() }, { merge: true });
  });
  try {
    await batch.commit();
    closeSheet();
    toast("개수를 고쳤어요.");
  } catch (e) { fail(e); }
}

// ----- running low (내 정보) -----
function renderLowStock() {
  const list = inventoryRows().filter((r) => !r.ahead && r.days !== null && r.days < LOW_DAYS);
  $("#lowStock").innerHTML = list.length ? list.map((r) => {
    const p = productById(r.pid);
    const url = p ? safeIherbUrl(p.url, productLabel(p)) : iherbSearchUrl("");
    return `<div class="low-row">
      ${productRow(r.pid, `<span class="low-left${r.days <= 0 ? " out" : ""}">${r.days <= 0 ? "다 떨어짐" : `약 ${r.days}일 치`}<br><small>${Math.max(0, r.count)}개 남음</small></span>`)}
      <a class="iherb-link low-link" href="${esc(url)}" target="_blank" rel="noopener">아이허브에서 주문하기 →</a>
    </div>`;
  }).join("") : `<p class="mc-note">10일 안에 떨어지는 제품이 없어요.</p>`;
}

// ----- history (내 정보) -----
const historyState = { logs: null, loading: false, loadedAt: 0 };

async function loadHistory(force = false) {
  if (!state.user || historyState.loading) return;
  // Wait for the first logs snapshot: a query sent right at sign-in can go out before the auth token does.
  if (!state.logsLoaded) { renderHistory(); return; }
  if (!force && historyState.logs && Date.now() - historyState.loadedAt < 60000) { renderHistory(); return; }
  historyState.loading = true;
  renderHistory();
  const uid = state.user.uid;
  try {
    const snap = await getDocs(query(collection(db, "users", uid, "logs"), where("day", ">=", epochDay() - 190)));
    // Signed out (or switched account) while this was loading: drop the result.
    if (!state.user || state.user.uid !== uid) { historyState.loading = false; return; }
    historyState.logs = snap.docs.map((d) => {
      const v = d.data();
      if (v.kind) return v;
      const it = state.items.find((x) => x.id === v.itemId);
      return { ...v, kind: "extra", productId: it ? it.productId : null, name: it ? it.name : "" };
    });
    historyState.loadedAt = Date.now();
  } catch (e) {
    if (state.user && state.user.uid === uid) fail(e);
  }
  historyState.loading = false;
  renderHistory();
}

// ----- 히스토리: 🔥 숫자 요약 · 📅 달력 · 🧬 사이클 타임라인 · 📊 월별 제품별 꾸준함 -----
const histView = { ym: null, sel: null, mode: "day" };

function histData() {
  const today = epochDay();
  const times = mealTimes(state.settings);
  const entriesFor = (d) => dayEntries({ cycle: state.cycle, extras: state.items, day: d, times });
  // Today comes from the live snapshot so the calendar moves as you tap 완료.
  const past = (historyState.logs || []).filter((l) => l.day !== today);
  const todayLogs = Object.entries(state.logs)
    .filter(([k]) => parseInt(k, 10) === today)
    .map(([k, status]) => {
      const key = k.slice(String(today).length + 1);
      const e = entriesFor(today).find((x) => x.key === key);
      return { day: today, key, status, productId: e ? e.productId : null, name: e ? entryName(e) : "" };
    });
  const logs = [...past, ...todayLogs];
  const c = state.cycle;
  const starts = [];
  if (c) {
    for (const h of c.history || []) if (typeof h.startDay === "number") starts.push(h.startDay);
    starts.push(c.startDay);
  }
  const firstDay = Math.min(today, ...logs.map((l) => l.day), ...starts, ...state.items.map((it) => it.createdDay || today));
  const stats = dayStats({ logs, expectedFor: (d) => entriesFor(d).map((e) => e.key), from: Math.max(firstDay, today - 190), to: today });
  return { today, logs, stats, firstDay, entriesFor };
}

function cycleTimeline() {
  const c = state.cycle;
  if (!c) return [];
  const code = (h) => {
    const i = state.plan ? state.plan.methods.findIndex((m) => m.id === h.methodId) : -1;
    return `${i === -1 ? "?" : i + 1}-${h.round || 1}`;
  };
  const rows = (c.history || []).map((h) => ({ code: code(h), title: h.title, from: h.startDay, to: h.endDay, pids: h.productIds || [] }));
  rows.push({ code: code(c), title: c.title, from: c.startDay, to: null, pids: [...new Set((c.items || []).map((it) => it.productId))], now: true });
  return rows.filter((r) => typeof r.from === "number");
}

const fmtMD = (d) => { const x = new Date(d * 86400000); return `${x.getUTCMonth() + 1}/${x.getUTCDate()}`; };
const pct = (r) => `${Math.round(r * 100)}%`;

function renderHistory() {
  const box = $("#historyList");
  if (!historyState.logs) {
    box.innerHTML = `<p class="mc-note">${historyState.loading || !state.logsLoaded ? "불러오는 중이에요…" : ""}</p>`;
    return;
  }
  const { today, logs, stats, firstDay, entriesFor } = histData();
  const t0 = new Date(today * 86400000);
  if (!histView.ym) histView.ym = [t0.getUTCFullYear(), t0.getUTCMonth() + 1];
  if (histView.sel === null) histView.sel = today;
  const [y, m] = histView.ym;

  // ① 숫자 요약
  const st = streak(stats, today, firstDay);
  const w = weekRates(stats, today, firstDay);
  const diff = w.rate !== null && w.prev !== null ? Math.round((w.rate - w.prev) * 100) : null;
  const top = `<div class="hist-top">
    <div class="hist-stat"><span class="big">🔥 ${st}일</span><span>연속 다 챙김</span></div>
    <div class="hist-stat"><span class="big">${w.rate === null ? "—" : pct(w.rate)}</span><span>최근 7일 복용률${diff === null || diff === 0 ? "" : ` <b class="${diff > 0 ? "up" : "down"}">${diff > 0 ? "▲" : "▼"}${Math.abs(diff)}%</b>`}</span></div>
  </div>`;

  // ② 달력
  const g = monthGrid(y, m);
  const starts = new Map(cycleTimeline().map((r) => [r.from, r.code]));
  const cal = `<div class="cal">
    <div class="cal-head"><button type="button" class="cal-nav" data-hist-month="-1" aria-label="이전 달">‹</button><strong>${y}년 ${m}월</strong>
      <button type="button" class="cal-nav" data-hist-month="1" aria-label="다음 달"${g.last >= today ? " disabled" : ""}>›</button></div>
    <div class="cal-grid">${["월", "화", "수", "목", "금", "토", "일"].map((d) => `<span class="cal-dow">${d}</span>`).join("")}
      ${g.rows.flat().map((d) => {
        if (d === null) return `<span></span>`;
        const lv = dayLevel(stats.get(d), { today, firstDay });
        const mark = starts.get(d);
        return `<button type="button" class="cal-day lv-${lv}${d === today ? " today" : ""}${d === histView.sel ? " sel" : ""}" data-hist-day="${d}" aria-label="${fmtMD(d)}">
          ${new Date(d * 86400000).getUTCDate()}${mark ? `<i class="cal-mark" title="${esc(mark)} 시작"></i>` : ""}</button>`;
      }).join("")}
    </div>
    <div class="cal-legend"><span><i class="lv-full"></i>다 먹음</span><span><i class="lv-part"></i>일부</span><span><i class="lv-none"></i>못 먹음</span><span><i class="cal-mark"></i>사이클 시작</span></div>
  </div>`;

  // 날짜 상세 / ④ 월별 제품별 꾸준함
  const seg = `<div class="seg hist-seg" role="group"><button type="button" class="${histView.mode === "day" ? "on" : ""}" data-hist-view="day">${fmtMD(histView.sel)} 기록</button><button type="button" class="${histView.mode === "month" ? "on" : ""}" data-hist-view="month">${m}월 제품별</button></div>`;
  let detail = "";
  if (histView.mode === "month") {
    const rows = productConsistency({
      logs, from: Math.max(g.first, firstDay), to: Math.min(g.last, today),
      expectedEntries: (d) => entriesFor(d).map((e) => ({ productId: e.productId, name: entryName(e) }))
    });
    detail = rows.length ? rows.map((r) => {
      const p = productById(r.productId);
      return `<div class="hbar"><span class="hbar-name">${esc(p ? p.name : r.name || "제품")}</span>
        <span class="hbar-track"><span class="hbar-fill${r.rate < 0.7 ? " low" : ""}" style="width:${Math.round(r.rate * 100)}%"></span></span>
        <span class="hbar-num">${r.taken}/${r.days}일</span></div>`;
    }).join("") : `<p class="mc-note">${m}월 기록이 없어요.</p>`;
  } else {
    const d = histView.sel;
    const dayLogs = new Map(logs.filter((l) => l.day === d).map((l) => [l.key, l]));
    const exp = d >= firstDay ? entriesFor(d) : [];
    const items = [...exp.map((e) => ({ key: e.key, meal: e.meal, name: entryName(e), status: dayLogs.get(e.key)?.status }))];
    for (const [k, l] of dayLogs) if (!items.some((x) => x.key === k)) items.push({ key: k, meal: mealOfKey(k), name: l.name || (l.productId && productById(l.productId)?.name) || "영양제", status: l.status });
    const groups = [...MEALS.map((x) => [x.key, x.label]), [null, "기타"]]
      .map(([key, label]) => [label, items.filter((x) => (x.meal || null) === key)]).filter(([, l]) => l.length);
    const chip = (s) => s === "TAKEN" ? `<span class="chip taken">먹음</span>` : s === "SKIPPED" ? `<span class="chip skipped">건너뜀</span>`
      : `<span class="chip">${d === today ? "아직" : "안 먹음"}</span>`;
    detail = groups.length ? groups.map(([label, l]) => `<div class="hday"><span class="hday-meal">${label}</span>
      <div class="hday-list">${l.map((x) => `<div class="hday-row"><span>${esc(x.name)}</span>${chip(x.status)}</div>`).join("")}</div></div>`).join("")
      : `<p class="mc-note">이 날은 기록이 없어요.</p>`;
  }

  // ③ 사이클 타임라인
  const tl = cycleTimeline();
  const timeline = tl.length ? `<div class="tl"><div class="tl-title">사이클 타임라인</div>${tl.map((r) => {
    const names = r.pids.map((pid) => productById(pid)?.name).filter(Boolean);
    return `<div class="tl-row${r.now ? " now" : ""}"><span class="chip code">${esc(r.code)}</span>
      <div class="tl-body"><div class="tl-line"><strong>${esc(r.title || "")}</strong><span>${fmtMD(r.from)} ~ ${r.to ? fmtMD(r.to - 1) : "진행 중"}</span></div>
      ${names.length ? `<div class="tl-prods">${esc(names.join(", "))}</div>` : ""}</div></div>`;
  }).join("")}</div>` : "";

  box.innerHTML = top + cal + seg + `<div class="hist-detail">${detail}</div>` + timeline;
}

function handleHistoryClick(e) {
  const t = e.target.closest("[data-hist-month],[data-hist-day],[data-hist-view]");
  if (!t || !t.closest("#historyList")) return false;
  if (t.dataset.histMonth) {
    let [y, m] = histView.ym;
    m += parseInt(t.dataset.histMonth, 10);
    if (m < 1) { m = 12; y--; } else if (m > 12) { m = 1; y++; }
    histView.ym = [y, m];
  } else if (t.dataset.histDay) {
    histView.sel = parseInt(t.dataset.histDay, 10);
    histView.mode = "day";
  } else if (t.dataset.histView) histView.mode = t.dataset.histView;
  renderHistory();
  return true;
}

// ---------- extra supplements (추가 영양제) ----------
function daysText(days) {
  const d = [...(days || [])].sort();
  if (d.length === 7) return "매일";
  if (d.join() === "1,2,3,4,5") return "평일";
  return d.map((x) => DAY_LABELS[x - 1]).join("·");
}

// 추가 영양제 tab has two menus: 나의 영양제 (what I take) and 추가하기 (catalog + sets).
let extrasView = null;
function renderExtrasView() {
  const view = extrasView || (state.items.length ? "mine" : "add");
  document.querySelectorAll("[data-extras-view]").forEach((b) => b.classList.toggle("on", b.dataset.extrasView === view));
  $("#extrasMine").hidden = view !== "mine";
  $("#extrasAddView").hidden = view !== "add";
  $("#extrasCount").textContent = state.items.length ? String(state.items.length) : "";
}
function setExtrasView(v) { extrasView = v; renderExtrasView(); window.scrollTo(0, 0); }

function renderExtras() {
  renderExtrasView();
  const box = $("#extrasList");
  const order = (it) => MEALS.findIndex((m) => m.key === extraMeals(it)[0]);
  const items = [...state.items].sort((a, b) => order(a) - order(b));
  if (!items.length) {
    box.innerHTML = `<div class="empty"><strong>아직 추가 영양제가 없어요.</strong><span>"추가하기"에서 제품을 고르거나 상황별 세트를 한 번에 넣을 수 있어요.</span></div>`;
    return;
  }
  box.innerHTML = items.map((it) => {
    const p = it.productId ? productById(it.productId) : null;
    const name = p ? p.name : it.name || "이름 없음";
    const left = it.productId ? invCount(it.productId) : null;
    return `<div class="item">
      <div class="item-pic">${thumbHtml(name, photoFor(it))}${p ? iherbLinkFor(p.id) : ""}</div>
      <button class="item-body" data-edit-item="${esc(it.id)}">
        ${p && p.brand ? `<span class="opt-brand">${esc(p.brand)}</span>` : ""}
        <span class="item-name">${esc(name)}</span>
        <span class="item-meta">${it.setTitle ? `<span class="chip set">${esc(it.setTitle)}</span>` : ""}${extraMeals(it).map((m) => `<span class="chip meal">${mealLabel(m)}</span>`).join("")}${it.memo ? `<span>${esc(it.memo)}</span>` : ""}<span>${esc(daysText(it.days))}</span><span>${fmtNum(extraAmount(it))}${esc(unitOf(it.productId))}씩</span>${left === null ? "" : `<span class="chip stock">재고 ${Math.max(0, left)}</span>`}</span>
      </button>
      <button class="btn-small" data-edit-item="${esc(it.id)}">수정</button>
    </div>`;
  }).join("");
}

// Step 1: pick a product from the shared catalog.
function openProductPicker() {
  openSheet("제품 목록에서 고르기", `<input id="pickSearch" class="search" type="search" placeholder="제품명이나 브랜드로 찾기" aria-label="제품 검색"><p class="hint">유산균 사이클(사이클 4 포함) 제품은 여기서 빠져 있어요. 유산균 사이클 탭에서 관리해요.</p><div id="pickList"></div>`);
  renderProductPicker("");
}

function renderProductPicker(q) {
  const box = $("#pickList");
  if (!box) return;
  const query = q.trim().toLowerCase();
  // 유산균 사이클 products are managed in their own tab, so they are not offered here.
  const cycleIds = planProductIds(state.plan || defaultPlan());
  const onHand = (p) => (invCount(p.id) || 0) > 0 ? 1 : 0;
  const list = state.products.filter((p) => !cycleIds.has(p.id) && (!query || productLabel(p).toLowerCase().includes(query)))
    .sort((a, b) => onHand(b) - onHand(a));
  box.innerHTML = list.length ? list.map((p) => `<button type="button" class="opt pick-row" data-pick-product="${esc(p.id)}">
      ${thumbHtml(p.name, isSafePhoto(p.photo) ? p.photo : null, "opt-photo")}
      <span class="opt-text">${p.brand ? `<span class="opt-brand">${esc(p.brand)}</span>` : ""}<span class="opt-name">${esc(p.name)}</span><span class="opt-brand">${esc(describeAmount(p))}</span></span>
      ${takenItem(p.id) ? `<span class="chip taken">추가됨</span>` : onHand(p) ? `<span class="chip stock">재고 ${invCount(p.id)}</span>` : ""}
    </button>`).join("")
    : `<p class="mc-note">${query ? `"${esc(q)}"에 맞는 제품이 없어요.` : "제품 목록이 비어 있어요."}${isAdmin() ? " 관리자 탭에서 추가할 수 있어요." : " 관리자에게 추가를 요청해주세요."}</p>`;
}

// Step 2: how much, when, which days, and how many are on hand.
// One product is taken as one entry (several meals go inside it). The same iHerb product
// listed twice in the catalog counts as the same one.
function takenItem(pid) {
  const p = productById(pid);
  return state.items.find((it) => it.productId && (it.productId === pid
    || (p && p.iherbId && (productById(it.productId) || {}).iherbId === p.iherbId))) || null;
}
// A fixed id per product, so a double tap or two phones can't create a second entry.
function newItemRef(uid, pid) {
  const col = collection(db, "users", uid, "items");
  return pid ? doc(col, "p-" + pid) : doc(col);
}

function openItemSheet(itemId, fromProductId) {
  if (!itemId && fromProductId) {
    const have = takenItem(fromProductId);
    if (have) { itemId = have.id; fromProductId = null; toast("이미 먹고 있는 제품이라 수정 화면을 열었어요."); }
  }
  const it = itemId ? state.items.find((x) => x.id === itemId) : null;
  const prod = productById(fromProductId || (it && it.productId));
  const base = it || { perDose: 1, meal: "lunch", days: [1, 2, 3, 4, 5, 6, 7], productId: prod ? prod.id : null };
  const meals = extraMeals(base);
  const name = prod ? prod.name : (it && it.name) || "";
  const stock = prod ? (invCount(prod.id) ?? prod.count ?? 30) : "";
  openSheet(it ? "추가 영양제 수정" : "추가 영양제 등록", `
    <form id="itemForm" data-id="${esc(itemId || "")}" data-product="${esc(base.productId || "")}">
      ${prod ? `<div class="pick-head">${productRow(prod.id)}<a class="iherb-link" target="_blank" rel="noopener" href="${esc(safeIherbUrl(prod.url, productLabel(prod)))}">아이허브에서 보기 →</a></div>`
        : `<div class="field"><label for="fName">이름</label><input id="fName" required maxlength="80" value="${esc(name)}"></div>`}
      <div class="field"><span class="label-like">언제 먹나요 <small>(여러 개 고를 수 있어요)</small></span>
        <div class="meal-pick" role="group" aria-label="먹는 때">${MEALS.map((m) => `<button type="button" class="meal-chip ${meals.includes(m.key) ? "on" : ""}" data-meal="${m.key}" aria-pressed="${meals.includes(m.key)}">${m.label}</button>`).join("")}</div>
        <p class="hint">고른 끼니마다 "한 번에 몇 개"만큼 먹어요. 끼니 시간은 내 정보 → 복용 시간에서 바꿀 수 있어요.</p>
      </div>
      <div class="field"><label for="fDose">한 번에 몇 개</label><input id="fDose" type="number" min="0.5" step="0.5" inputmode="decimal" value="${esc(extraAmount(base))}"></div>
      <div class="field"><label for="fMemo">메모 (선택)</label><input id="fMemo" maxlength="40" placeholder="예: 운동 전 공복" value="${esc(base.memo || "")}"></div>
      <div class="field"><span class="label-like">요일</span>
        <div class="days">${DAY_LABELS.map((l, i) => `<button type="button" class="day-chip ${base.days.includes(i + 1) ? "on" : ""}" data-day="${i + 1}" aria-pressed="${base.days.includes(i + 1)}">${l}</button>`).join("")}</div>
      </div>
      ${prod ? `<div class="field"><label for="fStock">지금 가지고 있는 개수</label><input id="fStock" type="number" min="0" inputmode="numeric" value="${esc(stock)}">
        <p class="hint">재고 탭과 같은 숫자예요. 오늘 탭에서 완료를 누르면 줄어들어요.</p></div>` : ""}
      <div class="sheet-actions">
        <button type="button" class="btn-secondary" data-close-sheet>취소</button>
        <button type="submit" class="btn-primary">저장</button>
      </div>
      ${it ? `<button type="button" class="btn-danger-text" data-delete-item="${esc(it.id)}">추가 영양제에서 빼기</button>` : ""}
    </form>`);
}

async function saveItemForm(form) {
  const pid = form.dataset.product || null;
  const prod = pid ? productById(pid) : null;
  const name = prod ? prod.name : ($("#fName") ? $("#fName").value.trim() : "");
  if (!name) { if ($("#fName")) $("#fName").focus(); return; }
  const days = [...form.querySelectorAll(".day-chip.on")].map((b) => parseInt(b.dataset.day, 10));
  if (!days.length) { toast("요일을 하나 이상 골라주세요."); return; }
  const meals = [...form.querySelectorAll(".meal-chip.on")].map((b) => b.dataset.meal);
  if (!meals.length) { toast("아침·점심·저녁 중 하나 이상 골라주세요."); return; }
  const perDose = Math.max(0.5, parseFloat($("#fDose").value) || 1);
  const data = { name, productId: pid, perDose, meals, days, memo: ($("#fMemo").value || "").trim().slice(0, 40) };
  const uid = state.user.uid;
  if (!form.dataset.id && pid && takenItem(pid)) { closeSheet(); setExtrasView("mine"); toast("이미 나의 영양제에 있어요. 바꾸려면 수정을 눌러주세요."); return; }
  try {
    const batch = writeBatch(db);
    if (form.dataset.id) batch.update(doc(db, "users", uid, "items", form.dataset.id), { ...data, timeMinutes: deleteField(), meal: deleteField() });
    else batch.set(newItemRef(uid, pid), { ...data, createdDay: epochDay(), createdAt: serverTimestamp() });
    const stockInput = $("#fStock");
    if (pid && stockInput && stockInput.value !== "") {
      batch.set(invDoc(pid), { count: Math.max(0, parseInt(stockInput.value, 10) || 0), updatedAt: serverTimestamp() }, { merge: true });
    }
    await batch.commit();
    closeSheet();
    if (!form.dataset.id) setExtrasView("mine");
    toast(form.dataset.id ? "수정했어요." : "나의 영양제에 넣었어요. 오늘 탭에 나와요.");
  } catch (e) { fail(e); }
}

// ---------- 상황별 세트 ----------
// The admin builds named sets (운동 전 부스터 ...) in the 관리자 tab; anyone can add
// a whole set to their 추가 영양제 in one go.
let adminView = "products";
let setDraft = null;

function cleanSetItem(it) {
  return {
    productId: String(it.productId),
    perDose: Math.max(0.5, Number(it.perDose) || 1),
    meals: extraMeals({ meals: Array.isArray(it.meals) ? it.meals : [] }),
    memo: String(it.memo || "").slice(0, 40),
    // Sets that offer alternatives number them (1, 2, 3 ...); 0 = always part of the set.
    opt: Math.max(0, Math.min(9, parseInt(it.opt, 10) || 0))
  };
}
const OPT_MARKS = ["", "①", "②", "③", "④", "⑤", "⑥", "⑦", "⑧", "⑨"];
const setHasOptions = (s) => (s.items || []).some((it) => parseInt(it.opt, 10) > 0);

function setItemText(it) {
  const parts = [extraMeals(it).map(mealLabel).join("·"), `${fmtNum(it.perDose)}${unitOf(it.productId)}씩`];
  if (it.memo) parts.push(it.memo);
  return parts.join(" · ");
}

// Folded to the title; tap to open. Open/closed survives re-renders (openFolds).
const openFolds = new Set();
function foldAttrs(key) { return `data-fold="${esc(key)}"${openFolds.has(key) ? " open" : ""}`; }

// Sets with alternatives: which numbered option each set has selected (default ①).
const setChoice = {};
function setOptions(s) {
  const nums = [...new Set((s.items || []).map((it) => parseInt(it.opt, 10) || 0).filter((n) => n > 0))].sort((a, b) => a - b);
  return nums;
}
function chosenOpt(s) {
  const nums = setOptions(s);
  return nums.includes(setChoice[s.id]) ? setChoice[s.id] : nums[0];
}
function setLineHtml(it) {
  return `<div class="set-line">${productRow(it.productId, iherbLinkFor(it.productId))}<span class="set-dose">${esc(setItemText(it))}</span></div>`;
}
// Groups of one set's items: always-included ones, then one box per numbered option.
function setGroupsHtml(s, pickable) {
  const items = s.items || [];
  const common = items.filter((it) => !(parseInt(it.opt, 10) > 0));
  const sel = chosenOpt(s);
  return (common.length ? `<div class="opt-box common"><div class="opt-box-head"><span>항상 같이</span></div>${common.map(setLineHtml).join("")}</div>` : "") +
    setOptions(s).map((n) => {
      const list = items.filter((it) => parseInt(it.opt, 10) === n);
      const on = pickable && n === sel;
      return `<div class="opt-box${on ? " on" : ""}"${pickable ? ` data-set-choose="${esc(s.id)}" data-opt="${n}"` : ""}>
        <div class="opt-box-head">${pickable ? `<span class="opt-radio${on ? " on" : ""}" role="radio" aria-checked="${on}"></span>` : ""}<span class="opt-mark">${OPT_MARKS[n] || n}</span><span class="opt-box-title">${esc(list.map((it) => it.memo).filter(Boolean).join(" + ") || `${list.length}가지`)}</span></div>
        ${list.map(setLineHtml).join("")}
      </div>`;
    }).join("");
}

function setCard(s, actions, where = "x") {
  const items = s.items || [];
  const opts = setHasOptions(s);
  return `<details class="set-card" ${foldAttrs(`set:${where}:${s.id}`)}>
    <summary class="set-head"><strong>${esc(s.title)}</strong><span class="chip">${opts ? `${setOptions(s).length}개 중 택1` : `${items.length}가지`}</span><span class="fold-icon" aria-hidden="true"></span></summary>
    ${s.note ? `<p class="set-note">${esc(s.note)}</p>` : ""}
    ${opts ? `<p class="hint">${where === "offer" ? "원하는 조합을 골라 한 번에 추가하세요." : "번호 중 하나를 골라 먹는 세트예요."}</p>` : ""}
    <div class="set-items">${opts ? setGroupsHtml(s, where === "offer") : items.map(setLineHtml).join("")}</div>
    ${actions}
  </details>`;
}

// ---------- 관리자 → 사용자 통계 ----------
const adminStats = { data: null, loading: false, error: null };
async function loadAdminStats() {
  adminStats.loading = true; adminStats.error = null; renderAdminStats();
  try { adminStats.data = await callFunction("adminStats"); }
  catch (e) { console.warn(e); adminStats.error = e && e.code === "functions/permission-denied" ? "관리자만 볼 수 있어요." : "통계를 불러오지 못했어요. 잠시 후 다시 눌러주세요."; }
  adminStats.loading = false;
  renderAdminStats();
}
function fmtStatDate(ms) {
  if (!ms) return "—";
  const d = new Date(ms);
  return `${d.getFullYear()}.${d.getMonth() + 1}.${d.getDate()}`;
}
function agoText(ms) {
  if (!ms) return "기록 없음";
  const days = Math.floor((Date.now() - ms) / 86400000);
  return days <= 0 ? "오늘" : days === 1 ? "어제" : `${days}일 전`;
}
function renderAdminStats() {
  const box = $("#adminStats");
  const s = adminStats.data;
  const head = `<div class="rot-top"><p class="hint">구글로 가입한 사람들의 통계예요. 이메일은 일부만 보여요.${s ? ` · ${new Date(s.at).toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" })} 기준` : ""}</p>
    <button type="button" class="btn-small" id="statsReload"${adminStats.loading ? " disabled" : ""}>${adminStats.loading ? "불러오는 중…" : "새로고침"}</button></div>`;
  if (!s) {
    box.innerHTML = head + (adminStats.error ? `<div class="empty"><strong>${esc(adminStats.error)}</strong></div>` : `<div class="empty"><strong>통계를 불러오는 중이에요…</strong></div>`);
    return;
  }
  const tile = (label, v, sub = "") => `<div class="stat-tile"><span class="stat-label">${label}</span><strong>${v}</strong>${sub ? `<span class="stat-sub">${sub}</span>` : ""}</div>`;
  const max = Math.max(1, ...s.daily.map((d) => d.count));
  const W = 300, H = 90, bw = W / s.daily.length;
  const bars = s.daily.map((d, i) => {
    const h = Math.round((d.count / max) * (H - 16));
    return `<rect x="${(i * bw + 1).toFixed(1)}" y="${H - 12 - h}" width="${(bw - 2).toFixed(1)}" height="${Math.max(h, d.count ? 2 : 0)}" rx="2"><title>${fmtStatDate(d.day * 86400000)} ${d.count}명</title></rect>`;
  }).join("");
  const first = new Date(s.daily[0].day * 86400000), last = new Date(s.daily[s.daily.length - 1].day * 86400000);
  box.innerHTML = head + `
    <div class="stat-grid">${tile("전체 가입자", s.total + "명")}${tile("오늘 신규", s.newToday + "명")}${tile("7일 신규", s.new7 + "명")}${tile("30일 신규", s.new30 + "명")}</div>
    <div class="h-stat-card"><h3 class="sub-head">최근 30일 가입 추이</h3>
      <svg class="stat-bars" viewBox="0 0 ${W} ${H}" role="img" aria-label="일별 가입자">${bars}
        <text x="0" y="${H}" class="stat-axis">${first.getUTCMonth() + 1}/${first.getUTCDate()}</text><text x="${W}" y="${H}" text-anchor="end" class="stat-axis">${last.getUTCMonth() + 1}/${last.getUTCDate()}</text></svg></div>
    <div class="stat-grid">${tile("오늘 접속", s.active1 + "명")}${tile("7일 접속", s.active7 + "명", s.total ? Math.round((s.active7 / s.total) * 100) + "%" : "")}${tile("30일 접속", s.active30 + "명", s.total ? Math.round((s.active30 / s.total) * 100) + "%" : "")}${tile("알림 켠 사람", s.pushUsers + "명")}</div>
    <div class="stat-grid">${tile("Family", s.families + "개", s.familyUsers + "명 참여")}${tile("건강 앱 체크인", s.healthUsers + "명", "Vitaday Health")}</div>
    <div class="h-stat-card"><h3 class="sub-head">최근 가입한 사람</h3>
      ${s.recent.length ? s.recent.map((u) => `<div class="stat-user"><div><strong>${esc(u.name)}</strong><span class="stat-sub">${esc(u.email)}</span></div><div class="stat-when"><span>가입 ${fmtStatDate(u.created)}</span><span>접속 ${agoText(u.lastActive)}</span></div></div>`).join("") : `<p class="hint">아직 가입한 사람이 없어요.</p>`}
    </div>
    <p class="fine">접속은 앱을 열어 로그인 상태가 갱신된 시점 기준이에요.</p>`;
}

function renderAdmin() {
  document.querySelectorAll("[data-admin-view]").forEach((b) => b.classList.toggle("on", b.dataset.adminView === adminView));
  $("#adminProducts").hidden = adminView !== "products";
  $("#adminSets").hidden = adminView !== "sets";
  $("#adminStats").hidden = adminView !== "stats";
  if (adminView === "stats") { renderAdminStats(); if (!adminStats.data && !adminStats.loading && !adminStats.error) loadAdminStats(); }
  renderProducts();
  const box = $("#setAdminList");
  box.innerHTML = state.sets.length
    ? state.sets.map((s) => setCard(s, `<div class="set-actions"><button type="button" class="btn-small" data-set-edit="${esc(s.id)}">수정</button></div>`, "admin")).join("")
    : `<div class="empty"><strong>아직 상황별 세트가 없어요.</strong><span>"+ 새 세트"로 운동 전 부스터처럼 같이 먹는 제품 묶음을 만들면, 사용자가 추가 영양제 탭에서 한 번에 등록할 수 있어요.</span></div>`;
}

function openSetEditor(id, presetItems = null) {
  const s = id ? state.sets.find((x) => x.id === id) : null;
  setDraft = { id: s ? s.id : null, title: s ? s.title : "", note: s ? s.note || "" : "", items: s ? (s.items || []).map(cleanSetItem) : (presetItems || []), query: "" };
  openSheet(s ? "세트 수정" : "새 상황별 세트", `<form id="setForm">
    <div class="field"><label for="setTitle">세트 이름</label><input id="setTitle" maxlength="60" placeholder="예: 운동 퍼포먼스 부스터" value="${esc(setDraft.title)}"></div>
    <div class="field"><label for="setNote">설명 · 먹는 법</label><textarea id="setNote" rows="3" maxlength="400" placeholder="예: 운동 전 공복에 같이 먹어요.">${esc(setDraft.note)}</textarea></div>
    <div class="field"><span class="label-like">들어가는 제품</span><div id="setItems"></div></div>
    <div class="field"><label for="setPickSearch">제품 넣기</label><input id="setPickSearch" class="search" type="search" placeholder="제품명이나 브랜드로 찾기" autocomplete="off"><div id="setPickList"></div></div>
    <div class="sheet-actions"><button type="button" class="btn-secondary" data-close-sheet>취소</button><button type="submit" class="btn-primary">저장</button></div>
    ${s ? `<button type="button" class="btn-danger-text" data-set-delete="${esc(s.id)}">이 세트 삭제</button>` : ""}
  </form>`);
  renderSetItems();
  renderSetPick();
}

function renderSetItems() {
  const box = $("#setItems");
  if (!box || !setDraft) return;
  box.innerHTML = setDraft.items.length ? setDraft.items.map((it, i) => `<div class="set-edit-row">
      <div class="set-line">${productRow(it.productId)}<button type="button" class="btn-small" data-set-remove="${i}" aria-label="빼기">빼기</button></div>
      <div class="set-edit-fields">
        <label class="mini">한 번에 <input type="number" min="0.5" step="0.5" inputmode="decimal" data-set-dose="${i}" value="${esc(it.perDose)}"> ${esc(unitOf(it.productId))}</label>
        <div class="meal-pick small">${MEALS.map((m) => `<button type="button" class="set-meal ${it.meals.includes(m.key) ? "on" : ""}" data-set-meal="${i}" data-meal="${m.key}" aria-pressed="${it.meals.includes(m.key)}">${m.label}</button>`).join("")}</div>
        <input class="set-memo" maxlength="40" data-set-memo="${i}" placeholder="메모 (예: 운동 전 공복)" value="${esc(it.memo)}">
      </div>
    </div>`).join("") : `<p class="mc-note">아래에서 제품을 찾아 넣어주세요.</p>`;
}

function renderSetPick() {
  const box = $("#setPickList");
  if (!box || !setDraft) return;
  const q = setDraft.query.trim().toLowerCase();
  if (!q) { box.innerHTML = ""; return; }
  const have = new Set(setDraft.items.map((it) => it.productId));
  const list = state.products.filter((p) => !have.has(p.id) && productLabel(p).toLowerCase().includes(q)).slice(0, 20);
  box.innerHTML = list.length
    ? list.map((p) => `<button type="button" class="opt pick-row" data-set-add="${esc(p.id)}">${thumbHtml(p.name, isSafePhoto(p.photo) ? p.photo : null, "opt-photo")}<span class="opt-text">${p.brand ? `<span class="opt-brand">${esc(p.brand)}</span>` : ""}<span class="opt-name">${esc(p.name)}</span></span><span class="chip">+ 넣기</span></button>`).join("")
    : `<p class="mc-note">"${esc(setDraft.query)}"에 맞는 제품이 없어요. 먼저 제품 관리에서 아이허브 링크로 추가해주세요.</p>`;
}

function handleSetClick(e) {
  const choice = e.target.closest("[data-set-choose]");
  if (choice && !e.target.closest("a")) {
    setChoice[choice.dataset.setChoose] = parseInt(choice.dataset.opt, 10);
    renderSetOffers();
    return true;
  }
  const t = e.target.closest("#statsReload,[data-stock-add],[data-extras-view],[data-admin-view],#setNew,[data-set-edit],[data-set-add],[data-set-remove],[data-set-meal],[data-set-delete],[data-set-use]");
  if (!t) return false;
  if (t.dataset.stockAdd) openItemSheet(null, t.dataset.stockAdd);
  else if (t.dataset.extrasView) setExtrasView(t.dataset.extrasView);
  else if (t.dataset.adminView) { adminView = t.dataset.adminView; renderAdmin(); }
  else if (t.id === "statsReload") loadAdminStats();
  else if (t.id === "setNew") openSetEditor(null);
  else if (t.dataset.setEdit) openSetEditor(t.dataset.setEdit);
  else if (t.dataset.setUse) openSetAdd(t.dataset.setUse);
  else if (t.dataset.setDelete) {
    if (!confirm("이 세트를 삭제할까요? 이미 추가 영양제에 넣은 사람의 영양제는 그대로 남아요.")) return true;
    deleteDoc(doc(db, "sets", t.dataset.setDelete)).then(() => { closeSheet(); toast("세트를 삭제했어요."); }, fail);
  } else if (setDraft) {
    if (t.dataset.setAdd) {
      const p = productById(t.dataset.setAdd);
      setDraft.items.push({ productId: t.dataset.setAdd, perDose: 1, meals: ["lunch"], memo: "" });
      setDraft.query = "";
      $("#setPickSearch").value = "";
      renderSetItems();
      renderSetPick();
      if (p) toast(`${p.name}을(를) 넣었어요.`);
    } else if (t.dataset.setRemove) {
      setDraft.items.splice(parseInt(t.dataset.setRemove, 10), 1);
      renderSetItems();
    } else if (t.dataset.setMeal) {
      const it = setDraft.items[parseInt(t.dataset.setMeal, 10)];
      const on = it.meals.includes(t.dataset.meal);
      if (on && it.meals.length === 1) { toast("끼니를 하나 이상 골라주세요."); return true; }
      it.meals = on ? it.meals.filter((m) => m !== t.dataset.meal) : extraMeals({ meals: [...it.meals, t.dataset.meal] });
      renderSetItems();
    }
  }
  return true;
}

function handleSetInput(t) {
  if (!setDraft) return false;
  if (t.id === "setTitle") setDraft.title = t.value;
  else if (t.id === "setNote") setDraft.note = t.value;
  else if (t.id === "setPickSearch") { setDraft.query = t.value; renderSetPick(); }
  else if (t.dataset.setDose) setDraft.items[parseInt(t.dataset.setDose, 10)].perDose = parseFloat(t.value) || 1;
  else if (t.dataset.setMemo) setDraft.items[parseInt(t.dataset.setMemo, 10)].memo = t.value;
  else return false;
  return true;
}

async function saveSet() {
  const title = setDraft.title.trim();
  if (!title) { toast("세트 이름을 적어주세요."); $("#setTitle").focus(); return; }
  if (!setDraft.items.length) { toast("제품을 하나 이상 넣어주세요."); return; }
  const data = { title, note: setDraft.note.trim(), items: setDraft.items.map(cleanSetItem), updatedAt: serverTimestamp() };
  try {
    if (setDraft.id) await setDoc(doc(db, "sets", setDraft.id), data);
    else await setDoc(doc(collection(db, "sets")), { ...data, createdAt: serverTimestamp() });
    closeSheet();
    toast("세트를 저장했어요. 추가 영양제 탭에서 모두에게 보여요.");
  } catch (e) { fail(e); }
}

// 추가하기: products already on hand (재고) that are not taken yet, ready to add in one tap.
function stockOfferIds() {
  const cycleIds = planProductIds(state.plan || defaultPlan());
  return Object.entries(state.inventory)
    .filter(([pid, n]) => typeof n === "number" && n > 0 && !takenItem(pid) && !cycleIds.has(pid) && productById(pid))
    .sort((a, b) => b[1] - a[1])
    .map(([pid]) => pid);
}
function renderStockOffers() {
  const box = $("#stockOffers");
  const ids = stockOfferIds();
  box.hidden = !ids.length;
  if (!ids.length) { box.innerHTML = ""; return; }
  const famUse = new Set(otherMembers().flatMap((m) => Object.keys((m.status && m.status.use) || {})));
  box.innerHTML = `<div class="stock-card"><h3 class="sub-head">재고에 있는 제품</h3><p class="hint">이미 가지고 있는 제품이에요. 눌러서 바로 추가하세요.</p>
    ${ids.map((pid) => `<div class="stock-row">${productRow(pid)}
      <div class="stock-meta"><span class="chip stock">재고 ${invCount(pid)}개</span>${famUse.has(pid) ? `<span class="chip">가족이 먹는 중</span>` : ""}${iherbLinkFor(pid)}
      <button type="button" class="btn-small primary" data-stock-add="${esc(pid)}">추가</button></div></div>`).join("")}</div>`;
}

// 추가 영양제 tab: offer the sets.
function renderSetOffers() {
  const box = $("#setOffers");
  if (!state.sets.length) { box.innerHTML = ""; box.hidden = true; return; }
  box.hidden = false;
  box.innerHTML = `<h3 class="sub-head">상황별 세트</h3><p class="hint">상황에 맞게 같이 먹는 조합이에요. 한 번에 추가 영양제로 넣을 수 있어요.</p><p class="hint set-disclaimer">질병의 예방·치료를 위한 것이 아니며, 복용 전 전문가와 상담하세요.</p>` +
    state.sets.map((s) => {
      const all = (s.items || []).length && (s.items || []).every((it) => takenItem(it.productId));
      return setCard(s, `<div class="set-actions">${all ? `<span class="chip taken">모두 추가됨</span>` : ""}<button type="button" class="${all ? "btn-small" : "btn-small primary"}" data-set-use="${esc(s.id)}">${all ? "다시 보기" : setHasOptions(s) ? `${OPT_MARKS[chosenOpt(s)]} 조합 추가` : "이 세트 한 번에 추가"}</button></div>`, "offer");
    }).join("");
}

function openSetAdd(id) {
  const s = state.sets.find((x) => x.id === id);
  if (!s) return;
  const cycleUse = productsInUse({ cycle: state.cycle, extras: [] });
  const choose = setHasOptions(s);
  const sel = choose ? chosenOpt(s) : 0;
  const row = (raw, i) => {
    const it = cleanSetItem(raw);
    const p = productById(it.productId);
    const reason = takenItem(it.productId) ? "이미 추가 영양제에 있어요" : cycleUse.has(it.productId) ? "유산균 사이클에서 먹고 있어요" : "";
    const stock = invCount(it.productId) ?? (p && p.count) ?? 30;
    const on = !reason && (!choose || it.opt === 0 || it.opt === sel);
    return `<div class="set-add-row${reason ? " muted" : ""}">
      <label class="set-add-top"><input type="checkbox" data-set-pick="${i}" data-opt="${it.opt}" ${reason ? "data-blocked" : ""} ${on ? "checked" : ""}>${productRow(it.productId)}</label>
      <div class="set-add-meta"><span class="set-dose">${esc(setItemText(it))}</span>${reason ? `<span class="chip low">${reason}</span>` : ""}</div>
      <label class="mini">가지고 있는 개수 <input type="number" min="0" inputmode="numeric" data-set-stock="${i}" value="${esc(stock)}"></label>
    </div>`;
  };
  const all = (s.items || []).map((raw, i) => ({ raw, i, opt: parseInt(raw.opt, 10) || 0 }));
  const rows = !choose ? all.map((x) => row(x.raw, x.i)).join("")
    : (all.some((x) => !x.opt) ? `<div class="opt-box common"><div class="opt-box-head"><span>항상 같이</span></div>${all.filter((x) => !x.opt).map((x) => row(x.raw, x.i)).join("")}</div>` : "") +
      setOptions(s).map((n) => {
        const list = all.filter((x) => x.opt === n);
        return `<div class="opt-box${n === sel ? " on" : ""}" data-sheet-opt="${n}">
          <label class="opt-box-head"><input type="radio" name="setOpt" value="${n}" ${n === sel ? "checked" : ""}><span class="opt-mark">${OPT_MARKS[n] || n}</span><span class="opt-box-title">${esc(list.map((x) => x.raw.memo).filter(Boolean).join(" + "))}</span></label>
          ${list.map((x) => row(x.raw, x.i)).join("")}
        </div>`;
      }).join("");
  openSheet(s.title, `<form id="setAddForm" data-set="${esc(s.id)}">
    ${s.note ? `<p class="set-note">${esc(s.note)}</p>` : ""}
    <p class="hint">${choose ? "조합을 하나 고르면 그 묶음이 한 번에 체크돼요. " : ""}체크한 제품이 추가 영양제에 매일로 들어가요. 넣은 뒤에 하나씩 수정할 수 있어요.</p>
    ${rows}
    <div class="sheet-actions"><button type="button" class="btn-secondary" data-close-sheet>취소</button><button type="submit" class="btn-primary">추가하기</button></div>
  </form>`);
}

async function saveSetAdd(form) {
  const s = state.sets.find((x) => x.id === form.dataset.set);
  if (!s) return;
  const seen = new Set();
  const picked = [...form.querySelectorAll("[data-set-pick]:checked")].map((c) => parseInt(c.dataset.setPick, 10))
    .filter((i) => { const pid = s.items[i].productId; if (seen.has(pid) || takenItem(pid)) return false; seen.add(pid); return true; });
  if (!picked.length) { toast("추가할 제품을 하나 이상 체크해주세요."); return; }
  const uid = state.user.uid;
  const batch = writeBatch(db);
  for (const i of picked) {
    const it = cleanSetItem(s.items[i]);
    const p = productById(it.productId);
    batch.set(newItemRef(uid, it.productId), {
      name: p ? p.name : "", productId: it.productId, perDose: it.perDose, meals: it.meals, days: [1, 2, 3, 4, 5, 6, 7],
      memo: it.memo, setId: s.id, setTitle: s.title, createdDay: epochDay(), createdAt: serverTimestamp()
    });
    const stockInput = form.querySelector(`[data-set-stock="${i}"]`);
    if (stockInput && stockInput.value !== "") {
      batch.set(invDoc(it.productId), { count: Math.max(0, parseInt(stockInput.value, 10) || 0), updatedAt: serverTimestamp() }, { merge: true });
    }
  }
  try {
    await batch.commit();
    closeSheet();
    setExtrasView("mine");
    toast(`${s.title}: ${picked.length}가지를 나의 영양제에 넣었어요.`);
  } catch (e) { fail(e); }
}

// ---------- 가족 ----------
// A family shares one inventory (families/{id}/inventory): whoever takes a dose,
// it comes out of the same count. Schedules stay personal; each member publishes
// today's progress (families/{id}/status/{uid}) so the others can see it.
let famUnsubs = [];
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function invDoc(pid) {
  return state.family
    ? doc(db, "families", state.family.id, "inventory", pid)
    : doc(db, "users", state.user.uid, "inventory", pid);
}

function myName() {
  const nick = state.settings && typeof state.settings.nickname === "string" ? state.settings.nickname.trim() : "";
  if (nick) return nick.slice(0, 20);
  const u = state.user;
  return (u.displayName || (u.email || "").split("@")[0] || "멤버").slice(0, 20);
}

async function saveNickname() {
  const input = $("#nickInput");
  const nick = (input.value || "").trim().slice(0, 20);
  if (!nick) { toast("닉네임을 적어주세요."); input.focus(); return; }
  const uid = state.user.uid;
  try {
    await setDoc(settingsRef(), { nickname: nick, updatedAt: serverTimestamp() }, { merge: true });
    // Family members see it right away: on the member list and in their 오늘 tab.
    if (state.family) {
      await updateDoc(doc(db, "families", state.family.id), { [`names.${uid}`]: nick });
      lastStatusJson = "";
      publishStatus();
    }
    input.blur();
    toast(`닉네임을 "${nick}"(으)로 정했어요.`);
  } catch (e) { fail(e); }
}

function otherMembers() {
  if (!state.family) return [];
  return (state.family.members || []).filter((uid) => uid !== state.user.uid).map((uid) => ({
    uid, name: (state.family.names || {})[uid] || (state.familyStatus[uid] && state.familyStatus[uid].name) || "멤버", status: state.familyStatus[uid] || null
  }));
}

// Units per day of each product across the whole family.
function familyUse() {
  const use = { ...dailyUseAll({ cycle: state.cycle, extras: state.items }) };
  for (const m of otherMembers()) {
    for (const [pid, n] of Object.entries((m.status && m.status.use) || {})) {
      if (typeof n === "number") use[pid] = (use[pid] || 0) + n;
    }
  }
  return use;
}

function subscribeFamilyData() {
  famUnsubs.forEach((u) => u());
  famUnsubs = [];
  const uid = state.user.uid;
  const fid = state.family ? state.family.id : null;
  state.inventoryLoaded = false;
  state.familyStatus = {};
  lastStatusJson = "";
  const invCol = fid ? collection(db, "families", fid, "inventory") : collection(db, "users", uid, "inventory");
  famUnsubs.push(onSnapshot(invCol, (s) => {
    const inv = {};
    s.docs.forEach((d) => { const c = d.data().count; if (typeof c === "number") inv[d.id] = c; });
    state.inventory = inv;
    state.inventoryLoaded = true;
    migrateStock();
    runAutoFill();
    renderAll();
  }, fail));
  if (fid) {
    famUnsubs.push(onSnapshot(collection(db, "families", fid, "status"), (s) => {
      const st = {};
      s.docs.forEach((d) => { st[d.id] = d.data(); });
      state.familyStatus = st;
      renderAll();
    }, fail));
  }
}

// What the rest of the family sees about me today.
let lastStatusJson = "";
let statusTimer = null;
function publishStatus() {
  if (!state.family || !state.cycleLoaded || !state.itemsLoaded || !state.logsLoaded) return;
  clearTimeout(statusTimer);
  statusTimer = setTimeout(async () => {
    if (!state.family) return;
    const use = {};
    for (const [pid, n] of Object.entries(dailyUseAll({ cycle: state.cycle, extras: state.items }))) use[pid] = Math.round(n * 1000) / 1000;
    const payload = {
      name: myName(), day: epochDay(), use,
      entries: todayEntries().map((e) => ({ n: entryName(e), m: e.meal, s: e.status }))
    };
    const json = JSON.stringify(payload);
    if (json === lastStatusJson) return;
    lastStatusJson = json;
    try {
      await setDoc(doc(db, "families", state.family.id, "status", state.user.uid), { ...payload, updatedAt: serverTimestamp() });
    } catch (e) { lastStatusJson = ""; console.warn(e); }
  }, 600);
}

function renderFamilyToday() {
  const box = $("#familyToday");
  const others = otherMembers();
  if (!others.length) { box.innerHTML = ""; return; }
  const today = epochDay();
  box.innerHTML = `<h3 class="sub-head fam-head">Family 오늘</h3>` + others.map((m) => {
    const st = m.status;
    if (!st || st.day !== today) {
      return `<div class="fam-card"><div class="fam-top"><strong>${esc(m.name)}</strong><span class="chip">오늘 기록 없음</span></div></div>`;
    }
    const list = st.entries || [];
    const done = list.filter((e) => e.s === "TAKEN").length;
    const pending = MEALS.map((meal) => ({ meal, names: list.filter((e) => e.m === meal.key && e.s === "PENDING").map((e) => e.n) })).filter((x) => x.names.length);
    return `<div class="fam-card">
      <div class="fam-top"><strong>${esc(m.name)}</strong><span class="chip ${done === list.length && list.length ? "taken" : ""}">${list.length ? `${done}/${list.length} 먹음` : "먹을 것 없음"}</span></div>
      ${pending.length ? pending.map((x) => `<div class="fam-pending"><span class="chip meal">${x.meal.label}</span>${esc(x.names.join(", "))}</div>`).join("")
        : list.length ? `<p class="mc-note">오늘 다 챙겼어요 ✓</p>` : ""}
    </div>`;
  }).join("");
}

function renderFamily() {
  const box = $("#familyCard");
  if (!box) return;
  if (!state.familyLoaded) { box.innerHTML = `<p class="mc-note">불러오는 중이에요…</p>`; return; }
  const f = state.family;
  if (!f) {
    box.innerHTML = `<p class="hint">Family를 만들면 <strong>재고를 하나로 합쳐서</strong> 같이 써요. 누가 완료를 눌러도 같은 재고에서 빠지고, 오늘 탭에서 서로 먹었는지 볼 수 있어요. 먹는 스케줄은 각자 따로예요.</p>
      <div class="fam-form"><input id="famName" maxlength="30" placeholder="Family 이름 (예: 우리집)" aria-label="Family 이름"><button type="button" class="btn-small primary" id="famCreate">Family 만들기</button></div>
      <div class="fam-form"><input id="famCode" maxlength="6" placeholder="초대 코드 6자리" aria-label="초대 코드" autocapitalize="characters" autocomplete="off"><button type="button" class="btn-small" id="famJoin">들어가기</button></div>`;
    return;
  }
  const names = f.names || {};
  box.innerHTML = `<div class="fam-members">${(f.members || []).map((uid) => `<span class="chip ${uid === state.user.uid ? "taken" : ""}">${esc(names[uid] || "멤버")}${uid === state.user.uid ? " (나)" : ""}</span>`).join("")}</div>
    <p class="hint">Family 재고를 같이 써요. 아래 코드를 알려주면 내 정보 → Family에서 넣고 들어올 수 있어요.</p>
    <div class="fam-code"><span id="famCodeText">${esc(f.code || "")}</span><button type="button" class="btn-small" id="famCopy">코드 복사</button>${navigator.share ? `<button type="button" class="btn-small" id="famShare">공유</button>` : ""}</div>
    <button type="button" class="btn-danger-text" id="famLeave">Family에서 나가기</button>`;
}

function newCode() {
  const a = new Uint32Array(6);
  crypto.getRandomValues(a);
  return [...a].map((n) => CODE_CHARS[n % CODE_CHARS.length]).join("");
}

// My own counts join the family's: same product → added together.
async function mergeMyInventory(fid) {
  const uid = state.user.uid;
  const snap = await getDocs(collection(db, "users", uid, "inventory"));
  if (snap.empty) return 0;
  const batch = writeBatch(db);
  snap.docs.forEach((d) => {
    const c = d.data().count;
    if (typeof c === "number" && c > 0) batch.set(doc(db, "families", fid, "inventory", d.id), { count: increment(c), updatedAt: serverTimestamp() }, { merge: true });
    batch.delete(d.ref);
  });
  await batch.commit();
  return snap.size;
}

async function createFamily() {
  const name = ($("#famName").value || "").trim() || "우리집";
  const uid = state.user.uid;
  try {
    const ref = doc(collection(db, "families"));
    const code = newCode();
    const batch = writeBatch(db);
    batch.set(ref, { name, members: [uid], names: { [uid]: myName() }, code, createdBy: uid, createdAt: serverTimestamp() });
    batch.set(doc(db, "familyCodes", code), { familyId: ref.id });
    await batch.commit();
    await mergeMyInventory(ref.id);
    toast(`Family를 만들었어요. 초대 코드는 ${code}예요.`);
  } catch (e) { fail(e); }
}

async function joinFamily() {
  const code = ($("#famCode").value || "").trim().toUpperCase();
  if (!/^[A-Z0-9]{6}$/.test(code)) { toast("초대 코드 6자리를 넣어주세요."); return; }
  const uid = state.user.uid;
  try {
    const c = await getDoc(doc(db, "familyCodes", code));
    if (!c.exists()) { toast("그런 초대 코드가 없어요. 다시 확인해주세요."); return; }
    const fid = c.data().familyId;
    await updateDoc(doc(db, "families", fid), { members: arrayUnion(uid), [`names.${uid}`]: myName(), joinCode: code });
    await mergeMyInventory(fid);
    toast("Family에 들어왔어요. 내 재고도 Family 재고에 합쳤어요.");
  } catch (e) { fail(e); }
}

async function leaveFamily() {
  if (!state.family) return;
  if (!confirm("Family에서 나갈까요? Family 재고는 Family에 남고, 내 재고는 비어 있는 상태로 시작해요.")) return;
  const uid = state.user.uid;
  const fid = state.family.id;
  try {
    await deleteDoc(doc(db, "families", fid, "status", uid)).catch(() => {});
    await updateDoc(doc(db, "families", fid), { members: arrayRemove(uid), [`names.${uid}`]: deleteField() });
    toast("Family에서 나왔어요.");
  } catch (e) { fail(e); }
}

const APP_URL = "https://vitaday.web.app/";
async function copyText(text, done) {
  try { await navigator.clipboard.writeText(text); toast(done); }
  catch { prompt("아래 내용을 길게 눌러 복사하세요.", text); }
}
function copyAppLink() { return copyText(APP_URL, "링크를 복사했어요. 카톡이나 문자에 붙여넣으세요."); }
// Invite: the share sheet with the app link, plus the Family code when there is one.
async function inviteToApp() {
  const code = state.family && state.family.code;
  const text = code
    ? `Cho's Vitaday에서 영양제 같이 챙겨요! 👉 ${APP_URL}\n로그인 후 내 정보 → Family에서 초대 코드 ${code} 를 넣으면 우리 가족으로 들어와요.`
    : `Cho's Vitaday에서 영양제 같이 챙겨요! 👉 ${APP_URL}`;
  if (navigator.share) {
    try { await navigator.share({ title: "Cho's Vitaday", text }); return; }
    catch (e) { if (e && e.name === "AbortError") return; }
  }
  copyText(text, "초대 메시지를 복사했어요. 카톡이나 문자에 붙여넣으세요.");
}

async function copyFamilyCode(share) {
  const code = state.family && state.family.code;
  if (!code) return;
  const text = `Cho's Vitaday Family 초대 코드: ${code}\n${APP_URL}`;
  try {
    if (share && navigator.share) { await navigator.share({ text }); return; }
    await navigator.clipboard.writeText(code);
    toast("초대 코드를 복사했어요.");
  } catch { toast(`초대 코드: ${code}`); }
}

// ---------- me ----------
function renderMe() {
  const u = state.user;
  $("#meName").textContent = myName() || "이름 없음";
  const nickInput = $("#nickInput");
  if (document.activeElement !== nickInput) nickInput.value = (state.settings && state.settings.nickname) || "";
  nickInput.placeholder = u.displayName ? `예: ${u.displayName.slice(0, 10)}` : "예: 엄마";
  $("#meEmail").textContent = u.email || "";
  $("#inviteHint").textContent = state.family && state.family.code
    ? `초대하기를 누르면 링크와 Family 초대 코드(${state.family.code})가 같이 가요.`
    : "링크를 보내면 같은 앱을 바로 쓸 수 있어요.";
  const admin = isAdmin();
  const noAdmin = state.adminUids !== null && state.adminUids.length === 0;
  $("#meRole").textContent = admin ? "관리자 — 관리자 탭에서 제품과 상황별 세트를 관리해요" : "";
  $("#claimAdmin").hidden = !noAdmin;
  renderLowStock();
  if (state.tab === "me") renderHistory();
  renderMealTimes();
  renderNotify();
  renderFamily();
  renderMeSummaries();
}

// 내 정보 sections are folded; the title line says the gist of each.
function renderMeSummaries() {
  const low = inventoryRows().filter((r) => !r.ahead && r.days !== null && r.days < LOW_DAYS).length;
  $("#sumLow").textContent = low ? `${low}개` : "없음";
  $("#sumLow").classList.toggle("warn", !!low);
  $("#sumProfile").textContent = myName();
  const f = state.family;
  $("#sumFamily").textContent = !state.familyLoaded ? "" : f ? `${f.name || "우리집"} · ${(f.members || []).length}명` : "없음";
  const t = mealTimes(state.settings);
  $("#sumTimes").textContent = MEALS.map((m) => fmtTime(t[m.key])).join(" · ");
  $("#sumNotify").textContent = notifyOn() ? (localStorage.getItem("push") ? "켜짐 (앱 닫아도)" : "켜짐") : "꺼짐";
  const hs = historySummary();
  $("#sumHistory").textContent = hs;
}

function historySummary() {
  if (!historyState.logs) return "";
  const { today, stats, firstDay } = histData();
  const st = streak(stats, today, firstDay);
  const w = weekRates(stats, today, firstDay);
  return [st ? `🔥 ${st}일 연속` : "", w.rate !== null ? `7일 ${pct(w.rate)}` : ""].filter(Boolean).join(" · ");
}

const ME_FOLD_KEY = "meOpen";
function restoreMeFolds() {
  let open = [];
  try { open = JSON.parse(localStorage.getItem(ME_FOLD_KEY) || "[]"); } catch { open = []; }
  document.querySelectorAll("[data-me-fold]").forEach((d) => { d.open = open.includes(d.dataset.meFold); });
}
function saveMeFolds() {
  const open = [...document.querySelectorAll("[data-me-fold]")].filter((d) => d.open).map((d) => d.dataset.meFold);
  try { localStorage.setItem(ME_FOLD_KEY, JSON.stringify(open)); } catch { /* private mode */ }
}

function renderMealTimes() {
  const box = $("#mealTimes");
  if (!box || box.contains(document.activeElement)) return;
  const t = mealTimes(state.settings);
  box.innerHTML = MEALS.map((m) => `<label class="mt-row"><span>${m.label}</span><input type="time" data-meal-time="${m.key}" value="${fmtTime(t[m.key])}" step="300"></label>`).join("");
}

async function saveMealTime(input) {
  const [hh, mm] = (input.value || "").split(":").map(Number);
  if (!Number.isInteger(hh) || !Number.isInteger(mm)) return;
  const t = mealTimes(state.settings);
  const was = t[input.dataset.mealTime];
  if (was === hh * 60 + mm) return;
  t[input.dataset.mealTime] = hh * 60 + mm;
  const keys = MEALS.map((m) => m.key);
  for (let i = 1; i < keys.length; i++) {
    if (t[keys[i]] <= t[keys[i - 1]]) { toast("아침 → 점심 → 저녁 순서로 시간을 정해주세요."); input.value = fmtTime(was); return; }
  }
  try {
    await setDoc(settingsRef(), { mealTimes: t, updatedAt: serverTimestamp() }, { merge: true });
    toast(`${mealLabel(input.dataset.mealTime)} 시간을 ${fmtTime(t[input.dataset.mealTime])}로 바꿨어요.`);
  } catch (e) { fail(e); }
}

function notifyOn() {
  return localStorage.getItem("notify") === "1" && "Notification" in window && Notification.permission === "granted";
}

function renderNotify() {
  const on = notifyOn();
  $("#notifyBtn").textContent = on ? "알림 끄기" : "알림 켜기";
  const t = mealTimes(state.settings);
  const push = on && !!localStorage.getItem("push");
  $("#notifyState").textContent = on
    ? `켜짐 — ${push ? "앱을 닫아도 " : "앱이 열려 있을 때 "}아침 ${fmtTime(t.morning)} · 점심 ${fmtTime(t.lunch)} · 저녁 ${fmtTime(t.dinner)}에 아직 안 먹은 게 있으면 알려드려요.`
    : (isIos() && !isStandalone() ? "꺼짐 — 아이폰은 홈 화면에 추가한 앱에서 켤 수 있어요." : "꺼짐");
  // Both are sent by the server, so they only apply when background push is on.
  $("#notifyOpts").hidden = !push;
  const again = againMinutes(state.settings);
  document.querySelectorAll("[data-again]").forEach((b) => b.classList.toggle("on", Number(b.dataset.again) === again));
  $("#lowAlert").checked = !(state.settings && state.settings.lowAlert === false);
  $("#promoAlert").checked = !!(state.settings && state.settings.promoAlert === true);
  const tz = state.settings && state.settings.tz;
  $("#tzLine").textContent = tz ? `지금 기준: ${zoneLabel(tz)} 시간. 해외에 가면 앱을 열 때 자동으로 바뀌어요.` : "";
}
async function saveNotifyOption(data, msg) {
  try { await setDoc(settingsRef(), { ...data, updatedAt: serverTimestamp() }, { merge: true }); toast(msg); }
  catch (e) { fail(e); renderNotify(); }
}

// ---------- 할인 코드 (재고 탭) ----------
const PROMO_SOON = 30; // days of stock left that make a product worth buying in a sale
let promoOpen = false;
const promoSoonRows = () => inventoryRows().filter((r) => !r.ahead && r.days !== null && r.days < PROMO_SOON && productById(r.pid));
// 오늘 탭: one slim line, only while there is a code. Tapping it opens the full card in 재고.
function renderPromoToday(p, day) {
  const soon = p ? promoSoonRows().length : 0;
  $("#promoToday").innerHTML = p ? `<div class="promo-slim"><button type="button" class="promo-go" id="promoGo"><strong>아이허브 할인 코드</strong>
      <span>제품마다 최대 ${p.percent}% · ${esc(endNote(p, day) || endText(p))}</span>${soon ? `<span class="promo-need">곧 살 제품 ${soon}개 보기 ›</span>` : ""}</button>
    <button type="button" class="promo-code" data-promo-copy aria-label="${esc(p.code)} 코드 복사">${esc(p.code)}<small>복사</small></button></div>` : "";
}
function renderPromo() {
  const box = $("#promoCard");
  const day = epochDay();
  const p = promoNow();
  renderPromoToday(p, day);
  if (!p) {
    box.innerHTML = state.promos.length ? `<p class="hint promo-none">🏷️ 지금 확인된 아이허브 할인 코드가 없어요. 새 코드가 뜨면 여기에 나와요.</p>` : "";
    return;
  }
  const grade = promoGrade(state.promos, p, day);
  const last = endNote(p, day);
  const soon = promoSoonRows();
  const facts = [endText(p), p.minWon ? `${p.minWon / 10000}만원 이상` : "", p.appOnly ? "아이허브 앱에서만" : ""].filter(Boolean).join(" · ");
  const from = p.link || p.src || "";
  const source = /^https:\/\/(blog\.naver\.com|benefitshub\.co\.kr)\//.test(from) ? ` <a class="iherb-link" href="${esc(from)}" target="_blank" rel="noopener">출처</a>` : "";
  box.innerHTML = `<div class="promo-card"><div class="promo-top"><div><strong>아이허브 할인 코드</strong><span class="promo-max">제품마다 다름 · 최대 ${p.percent}%</span><span class="promo-facts">${esc(facts)}</span></div>
      <button type="button" class="promo-code" data-promo-copy aria-label="${esc(p.code)} 코드 복사">${esc(p.code)}<small>복사</small></button></div>
    <div class="promo-chips">${GRADE_TEXT[grade] ? `<span class="chip taken">${GRADE_TEXT[grade]}</span>` : ""}${last ? `<span class="chip low">${last}</span>` : ""}</div>
    ${soon.length ? `<details id="promoSoon"${promoOpen ? " open" : ""}><summary>곧 살 제품 <b>${soon.length}개</b> 실제 할인 확인하기<span class="fold-icon" aria-hidden="true"></span></summary>
      ${soon.map((r) => `<div class="promo-row"><span class="opt-name">${esc(productById(r.pid).name)}</span><span class="promo-days">약 ${r.days}일 치</span>${iherbLinkFor(r.pid)}</div>`).join("")}</details>` : ""}
    <p class="fine">제품마다 할인율이 다르고 적용 안 되는 제품도 많아요. ${p.appOnly ? "아이허브 앱의 장바구니에" : "장바구니에서 코드가 들어갔는지 보고, 없으면"} 위 코드를 복사해서 넣으세요.${source}</p></div>`;
  const d = $("#promoSoon");
  if (d) d.addEventListener("toggle", () => { promoOpen = d.open; });
}

// ---------- 여행 준비 ----------
let trip = null;
const dayInput = (day) => new Date(day * 86400000).toISOString().slice(0, 10);
const inputDay = (v) => { const t = Date.parse(v + "T00:00:00Z"); return Number.isFinite(t) ? Math.floor(t / 86400000) : null; };
const shortDay = (day) => { const d = new Date(day * 86400000); return `${d.getUTCMonth() + 1}월 ${d.getUTCDate()}일`; };
function openTrip() {
  const today = epochDay();
  if (!trip || trip.start < today) trip = { start: today + 1, end: today + 4, packed: new Set() };
  openSheet("여행 준비", `<p class="hint">여행 기간에 먹을 만큼 계산해 드려요. 요일별로 먹는 것도 맞춰서 세요.</p>
    <div class="trip-dates"><label class="field"><span>출발하는 날</span><input type="date" id="tripStart" min="${dayInput(today)}" value="${dayInput(trip.start)}"></label>
      <label class="field"><span>돌아오는 날</span><input type="date" id="tripEnd" min="${dayInput(today)}" value="${dayInput(trip.end)}"></label></div>
    <div id="tripList"></div>`);
  renderTrip();
}
function tripRows() {
  const times = mealTimes(state.settings);
  const named = (list) => list.map((e) => ({ ...e, name: entryName(e) }));
  return packList({
    start: trip.start, end: trip.end, today: epochDay(), counts: state.inventory,
    entriesFor: (day) => named(dayEntries({ cycle: state.cycle, extras: state.items, day, times })),
    pendingToday: named(todayEntries().filter((e) => e.status === "PENDING"))
  });
}
function renderTrip() {
  const box = $("#tripList");
  if (!box || !trip) return;
  const n = trip.end - trip.start + 1;
  if (!(n >= 1)) { box.innerHTML = `<p class="mc-note">돌아오는 날을 출발하는 날 뒤로 골라주세요.</p>`; return; }
  if (n > MAX_TRIP_DAYS) { box.innerHTML = `<p class="mc-note">${MAX_TRIP_DAYS}일까지 계산할 수 있어요.</p>`; return; }
  const rows = tripRows();
  if (!rows.length) { box.innerHTML = `<p class="mc-note">이 기간에 먹을 영양제가 없어요.</p>`; return; }
  const short = rows.filter((r) => r.short > 0).length;
  const unknown = rows.filter((r) => r.left === null).length;
  box.innerHTML = `<div class="trip-sum"><strong>${n}일 치 · ${rows.length}가지</strong>${short ? `<span class="chip low">${short}가지 모자라요</span>` : unknown ? `<span class="chip">재고 미등록 ${unknown}가지</span>` : `<span class="chip taken">재고로 충분해요</span>`}</div>
    ${rows.map((r) => `<div class="trip-row${trip.packed.has(r.key) ? " packed" : ""}">
      <label><input type="checkbox" data-trip-pack="${esc(r.key)}"${trip.packed.has(r.key) ? " checked" : ""}><span class="opt-name">${esc(r.name)}</span><strong>${fmtNum(r.need)}개</strong></label>
      ${r.short > 0 ? `<div class="trip-short">출발할 때 남는 재고 ${fmtNum(r.left)}개 · ${fmtNum(r.short)}개 부족 ${r.productId ? iherbLinkFor(r.productId) : ""}</div>` : ""}</div>`).join("")}
    ${state.family ? `<p class="hint">재고는 Family가 함께 쓰는 숫자예요. 가족이 먹을 양은 빼지 않았어요.</p>` : ""}
    <div class="sheet-actions"><button type="button" class="btn-secondary" id="tripCopy">목록 복사하기</button><button type="button" class="btn-primary" data-close-sheet>닫기</button></div>`;
}
function handleTripChange(t) {
  if (!trip) return false;
  if (t.dataset.tripPack) {
    if (t.checked) trip.packed.add(t.dataset.tripPack); else trip.packed.delete(t.dataset.tripPack);
    t.closest(".trip-row").classList.toggle("packed", t.checked);
    return true;
  }
  if (t.id !== "tripStart" && t.id !== "tripEnd") return false;
  const day = inputDay(t.value);
  if (day === null) return true;
  if (t.id === "tripStart") {
    const len = trip.end - trip.start;
    trip.start = Math.max(epochDay(), day);
    if (trip.end < trip.start) { trip.end = trip.start + Math.max(0, len); $("#tripEnd").value = dayInput(trip.end); }
  } else trip.end = day;
  renderTrip();
  return true;
}
function copyTrip() {
  const rows = tripRows();
  return copyText(`여행 영양제 (${shortDay(trip.start)}~${shortDay(trip.end)})\n` + rows.map((r) => `- ${r.name} ${fmtNum(r.need)}개`).join("\n"), "목록을 복사했어요.");
}

const TABS = ["today", "rotation", "extras", "inventory", "me", "products"];

function renderAll() {
  if (!state.user) return;
  const admin = isAdmin();
  $("#tabProducts").hidden = !admin;
  if (state.tab === "products" && state.adminUids !== null && !admin) { switchTab("today"); return; }
  renderHeader();
  renderToday();
  renderRotation();
  renderExtras();
  renderSetOffers();
  renderStockOffers();
  renderInventory();
  renderPromo();
  renderFamilyToday();
  $("#resetExtras").hidden = !state.items.length;
  $("#resetInventory").hidden = !Object.keys(state.inventory).length;
  $("#resetToday").hidden = !todayEntries().some((e) => e.status !== "PENDING");
  $("#invHint").textContent = state.family
    ? `${state.family.name || "Family"} 재고예요. Family 누가 완료를 눌러도 같이 줄어들어요. 새로 산 통은 "새 통 추가"로 더하세요.`
    : `오늘 탭에서 완료를 누르면 그만큼 줄어들어요. 새로 산 통은 "새 통 추가"로 더하세요.`;
  publishStatus();
  if (admin) renderAdmin();
  renderMe();
  runFromNotification();
  renderTrip(); // stock that arrives while the 여행 준비 sheet is open
}

// Phone back key: each tab change and each open sheet is a history entry, so
// back closes the sheet or returns to the previous tab like a native app.
let navStarted = false;
function switchTab(tab, opts = {}) {
  if (!TABS.includes(tab)) tab = "today";
  if (!opts.fromHistory) {
    if (!navStarted) { history.replaceState({ tab }, ""); navStarted = true; }
    else if (tab !== state.tab || (history.state && history.state.sheet)) history.pushState({ tab }, "");
  }
  state.tab = tab;
  document.querySelectorAll(".tab-btn").forEach((b) => b.classList.toggle("on", b.dataset.tab === tab));
  document.querySelectorAll(".panel").forEach((p) => { p.hidden = p.dataset.panel !== tab; });
  try { localStorage.setItem("tab", tab); } catch { /* private mode */ }
  window.scrollTo(0, 0);
  renderAll();
  if (tab === "me") loadHistory();
}

// ---------- sheets ----------
function openSheet(title, html) {
  if ($("#scrim").hidden) history.pushState({ tab: state.tab, sheet: true }, "");
  $("#sheetTitle").textContent = title;
  $("#sheetBody").innerHTML = html;
  $("#scrim").hidden = false;
  document.body.classList.add("sheet-open");
}
let skipPop = 0;
function closeSheet() {
  mealEdit = null;
  // Closed by a button (not the back key): drop the sheet's history entry too.
  if (!$("#scrim").hidden && history.state && history.state.sheet) { skipPop++; history.back(); }
  draftPlan = null;
  setDraft = null;
  restock = null;
  setup = null;
  $("#scrim").hidden = true;
  $("#sheetBody").innerHTML = "";
  document.body.classList.remove("sheet-open");
}

function photoPicker(current, note = "") {
  return `<div class="photo-field">
    <div class="photo-preview" id="photoPreview">${current ? `<img alt="" src="${current}">` : `<span>사진 없음</span>`}</div>
    <div class="photo-buttons">
      <label class="btn-small">사진 찍기<input type="file" accept="image/*" capture="environment" data-photo-input hidden></label>
      <label class="btn-small">앨범에서 선택<input type="file" accept="image/*" data-photo-input hidden></label>
      ${current ? `<button type="button" class="btn-small" data-photo-clear>사진 빼기</button>` : ""}
    </div>
    ${note ? `<p class="hint">${note}</p>` : ""}
  </div>`;
}

let sheetPhoto = null;
async function handlePhotoInput(input, onDone) {
  const file = input.files && input.files[0];
  if (!file) return;
  try {
    const data = await compressPhoto(file);
    onDone(data);
  } catch (e) { toast(e.message); }
  input.value = "";
}

function openProductSheet(productId) {
  const p = productById(productId);
  if (!p) return;
  sheetPhoto = isSafePhoto(p.photo) ? p.photo : null;
  openSheet("공용 제품 수정", `
    <form id="productForm" data-id="${esc(p.id)}">
      ${photoPicker(sheetPhoto, "모든 사용자에게 보이는 사진이에요. 직접 찍은 사진만 올려주세요 (아이허브 사진은 저작권 문제가 있어요).")}
      <div class="field"><label for="pName">제품명</label><input id="pName" required maxlength="120" value="${esc(p.name)}"></div>
      <div class="field"><label for="pBrand">브랜드</label><input id="pBrand" maxlength="80" value="${esc(p.brand)}"></div>
      <div class="row2">
        <div class="field"><label for="pDose">함량</label><input id="pDose" maxlength="40" value="${esc(p.dose)}" placeholder="1,000 mg"></div>
        <div class="field"><label for="pCount">개수</label><input id="pCount" type="number" min="0" inputmode="numeric" value="${esc(p.count ?? "")}"></div>
      </div>
      <div class="row2">
        <div class="field"><label for="pForm">형태</label><input id="pForm" maxlength="20" value="${esc(p.form)}" placeholder="캡슐"></div>
        <div class="field"><label for="pVolume">용량(액상·분말)</label><input id="pVolume" maxlength="20" value="${esc(p.volume)}" placeholder="500 ml"></div>
      </div>
      <div class="field"><label for="pUrl">아이허브 링크</label><input id="pUrl" type="url" maxlength="400" value="${esc(p.url)}"></div>
      <div class="sheet-actions">
        <button type="button" class="btn-secondary" data-close-sheet>취소</button>
        <button type="submit" class="btn-primary">저장</button>
      </div>
      <button type="button" class="btn-danger-text" data-delete-product="${esc(p.id)}">공용 목록에서 삭제</button>
    </form>`);
}

async function saveProductForm(form) {
  const name = $("#pName").value.trim();
  if (!name) { $("#pName").focus(); return; }
  const count = parseInt($("#pCount").value, 10);
  try {
    await updateDoc(doc(db, "products", form.dataset.id), {
      name,
      brand: $("#pBrand").value.trim(),
      dose: $("#pDose").value.trim(),
      count: Number.isFinite(count) && count > 0 ? count : null,
      form: $("#pForm").value.trim(),
      volume: $("#pVolume").value.trim(),
      url: $("#pUrl").value.trim(),
      photo: sheetPhoto,
      updatedAt: serverTimestamp()
    });
    closeSheet();
    toast("공용 목록을 수정했어요.");
  } catch (e) { fail(e); }
}

// ---------- import from links ----------
let importRows = [];
function openImportSheet() {
  importRows = [];
  const admin = isAdmin();
  openSheet("아이허브 링크로 추가", `
    <p class="hint">아이허브에서 <strong>공유 → 링크 복사</strong> 한 내용을 그대로 붙여넣으세요. 여러 개를 한꺼번에 붙여넣어도 돼요.
      아이허브 <strong>앱</strong>의 공유 링크는 이름이 안 들어 있어서 이름만 직접 적으시면 돼요. 아이허브 <strong>웹사이트</strong> 주소창의 주소를 붙여넣으면 이름까지 자동으로 채워져요.
      ${admin ? "관리자라서 <strong>공용 제품 목록</strong>에 저장돼요." : "<strong>내 스케줄</strong>에 저장돼요."}</p>
    <textarea id="importText" rows="5" placeholder="https://iherb.co/...&#10;https://kr.iherb.com/pr/.../12345"></textarea>
    <div class="sheet-actions"><button type="button" class="btn-primary" id="importParse">링크 읽기</button></div>
    <div id="importResult"></div>`);
}

function renderImportRows() {
  const admin = isAdmin();
  const box = $("#importResult");
  if (!importRows.length) { box.innerHTML = ""; return; }
  const needName = importRows.some((r) => r.needsName && !r.duplicate);
  box.innerHTML = `<p class="hint">${needName ? "<strong>이름 칸이 비어 있는 제품</strong>은 링크를 눌러 확인하고 이름을 적어주세요. " : ""}틀린 곳은 고쳐주세요.</p>` +
    importRows.map((r, i) => `<div class="import-row" data-index="${i}">
      <div class="import-photo">${thumbHtml(r.name, r.photo, "pphoto")}
        <label class="btn-small">사진<input type="file" accept="image/*" data-import-photo="${i}" hidden></label></div>
      <div class="import-fields">
        <input data-imp="name" class="${r.needsName && !r.name.trim() ? "need" : ""}" value="${esc(r.name)}" placeholder="${r.needsName ? "제품 이름을 적어주세요" : "제품명"}" aria-label="제품명">
        ${r.needsName ? `<a class="iherb-link" href="${esc(r.url)}" target="_blank" rel="noopener">어떤 제품인지 링크 열어 확인 →</a>` : ""}
        <input data-imp="brand" value="${esc(r.brand)}" placeholder="브랜드" aria-label="브랜드">
        <div class="row2"><input data-imp="dose" value="${esc(r.dose)}" placeholder="함량" aria-label="함량">
          <input data-imp="count" type="number" min="0" value="${esc(r.count ?? "")}" placeholder="개수" aria-label="개수"></div>
        ${r.duplicate ? `<span class="chip low">이미 목록에 있어요 — ${r.existingId ? "있는 제품을 써요" : "건너뜀"}</span>` : ""}
        ${r.fromShot ? `<a class="iherb-link" href="${esc(r.url)}" target="_blank" rel="noopener">아이허브에서 찾아보기 →</a>` : ""}
      </div>
      <button type="button" class="rot-del" data-import-remove="${i}" aria-label="빼기">✕</button>
    </div>`).join("") +
    `<div class="sheet-actions"><button type="button" class="btn-secondary" data-close-sheet>취소</button>
      <button type="button" class="btn-primary" id="importSave">${admin ? "공용 목록에 저장" : "내 스케줄에 추가"} (${importRows.filter((r) => !r.duplicate).length}개)</button></div>
`;
}

function parseImport() {
  const text = $("#importText").value;
  const links = parseIherbLinks(text);
  const bad = findUnsupportedLinks(text);
  const admin = isAdmin();
  importRows = links.map((l) => ({
    ...l,
    photo: null,
    duplicate: admin
      ? state.products.some((p) => (l.iherbId && p.iherbId === l.iherbId) || p.url === l.url)
      : state.items.some((it) => (l.iherbId && it.iherbId === l.iherbId) || it.url === l.url)
  }));
  renderImportRows();
  const firstEmpty = $("#importResult input.need");
  if (firstEmpty) firstEmpty.focus();
  if (bad.length) toast(`제품 링크가 아닌 주소 ${bad.length}개는 건너뛰었어요. 제품 페이지에서 공유해주세요.`);
  else if (!links.length) toast("아이허브 제품 링크를 찾지 못했어요. 제품 페이지에서 공유 → 링크 복사를 해주세요.");
}

async function saveImport() {
  const admin = isAdmin();
  const unnamed = importRows.findIndex((r) => !r.duplicate && !r.name.trim());
  if (unnamed !== -1) {
    toast("이름이 비어 있는 제품이 있어요. 이름을 적거나 ✕로 빼주세요.");
    const el = document.querySelector(`.import-row[data-index="${unnamed}"] [data-imp="name"]`);
    if (el) { el.classList.add("need"); el.focus(); }
    return;
  }
  const rows = importRows.filter((r) => !r.duplicate);
  const makeSet = !!($("#shotMakeSet") && $("#shotMakeSet").checked);
  if (!rows.length && !makeSet) { toast("저장할 제품이 없어요."); return; }
  if (!admin) { toast("제품 추가는 관리자만 할 수 있어요."); return; }
  const uid = state.user.uid;
  try {
    const batch = writeBatch(db);
    const ids = [];
    for (const r of importRows) {
      if (r.duplicate) { if (r.existingId) ids.push(r.existingId); continue; }
      const ref = doc(collection(db, "products"));
      ids.push(ref.id);
      batch.set(ref, {
        name: r.name.trim(), brand: (r.brand || "").trim(), dose: (r.dose || "").trim(),
        count: r.count || null, form: r.form || "", volume: r.volume || "",
        url: r.url, iherbId: r.iherbId || null, photo: r.photo || null, createdBy: uid, createdAt: serverTimestamp()
      });
    }
    if (rows.length) await batch.commit();
    closeSheet();
    if (rows.length) toast(`${rows.length}개를 저장했어요.`);
    if (makeSet && ids.length) {
      adminView = "sets";
      renderAdmin();
      openSetEditor(null, ids.map((id) => ({ productId: id, perDose: 1, meals: ["lunch"], memo: "" })));
    }
  } catch (e) { fail(e); }
}

// ---------- 캡처로 추가 (admin) ----------
// Reads product names out of an iHerb screenshot in the browser (no server).
let ocrScript = null;
function loadOcr() {
  if (!ocrScript) {
    ocrScript = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = "ocr/tesseract.min.js";
      s.onload = resolve;
      s.onerror = () => { ocrScript = null; reject(new Error("글자 인식 도구를 불러오지 못했어요. 인터넷 연결을 확인해주세요.")); };
      document.head.appendChild(s);
    });
  }
  return ocrScript;
}

function fileToImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("사진을 읽을 수 없어요.")); };
    img.src = url;
  });
}

function cropPhoto(img, r) {
  const c = document.createElement("canvas");
  c.width = 320; c.height = 320;
  const g = c.getContext("2d");
  g.fillStyle = "#ffffff";
  g.fillRect(0, 0, 320, 320);
  g.drawImage(img, r.x, r.y, r.w, r.h, 0, 0, 320, 320);
  return c.toDataURL("image/jpeg", 0.82);
}

async function readShot(file, status) {
  await loadOcr();
  const img = await fileToImage(file);
  const W = img.naturalWidth, H = img.naturalHeight;
  // Only the text column, enlarged and in grey: reads Korean much better.
  const left = Math.round(W * 0.26);
  const scale = Math.min(2, Math.sqrt(12e6 / ((W - left) * H)));
  const c = document.createElement("canvas");
  c.width = Math.round((W - left) * scale); c.height = Math.round(H * scale);
  const g = c.getContext("2d");
  g.imageSmoothingQuality = "high";
  g.drawImage(img, left, 0, W - left, H, 0, 0, c.width, c.height);
  const px = g.getImageData(0, 0, c.width, c.height);
  const a = px.data;
  for (let i = 0; i < a.length; i += 4) { const v = 0.299 * a[i] + 0.587 * a[i + 1] + 0.114 * a[i + 2]; a[i] = a[i + 1] = a[i + 2] = v; }
  g.putImageData(px, 0, 0);
  const base = new URL("ocr/", location.href).href;
  const worker = await window.Tesseract.createWorker(["kor", "eng"], 1, {
    workerPath: base + "worker.min.js", corePath: base + "core", langPath: base + "lang", gzip: true,
    logger: (m) => {
      const pct = Math.round((m.progress || 0) * 100);
      if (/traineddata/.test(m.status)) status(`한글 인식 데이터 받는 중… ${pct}% (처음 한 번만)`);
      else if (/recogniz/.test(m.status)) status(`글자 읽는 중… ${pct}%`);
    }
  });
  try {
    await worker.setParameters({ preserve_interword_spaces: "1" });
    const { data } = await worker.recognize(c);
    const lines = (data.lines || []).map((l) => ({ t: l.text, x0: l.bbox.x0, y0: l.bbox.y0, x1: l.bbox.x1, y1: l.bbox.y1 }));
    return parseShot(lines, { width: c.width }).map((it) => {
      const top = it.top / scale;
      return { ...it, photo: cropPhoto(img, photoRect({ top }, W, H)) };
    });
  } finally {
    await worker.terminate();
  }
}

const normName = (s) => String(s || "").toLowerCase().replace(/[\s,.()®]/g, "");

function openShotSheet() {
  importRows = [];
  openSheet("캡처로 제품 추가", `
    <p class="hint">아이허브 앱의 <strong>공유된 상품 목록·장바구니·위시리스트</strong> 화면을 캡처해서 올리면, 제품 이름과 사진을 읽어서 채워줘요. 여러 장을 한 번에 골라도 돼요.
      글자를 기계가 읽는 거라 <strong>틀린 글자는 고쳐주세요.</strong> 처음 한 번은 한글 인식 데이터(약 7MB)를 받느라 시간이 조금 걸려요.</p>
    <label class="btn-primary wide shot-pick">캡처 사진 고르기<input type="file" accept="image/*" multiple id="shotFile" hidden></label>
    <p id="shotStatus" class="mc-note" aria-live="polite"></p>
    <label class="check-row"><input type="checkbox" id="shotMakeSet" checked> 저장한 뒤 이 제품들로 상황별 세트 만들기</label>
    <div id="importResult"></div>`);
}

async function handleShotFiles(files) {
  const status = (msg) => { const el = $("#shotStatus"); if (el) el.textContent = msg; };
  const list = [...files].filter((f) => /^image\//.test(f.type));
  if (!list.length) return;
  let found = 0;
  try {
    for (const [n, f] of list.entries()) {
      status(list.length > 1 ? `${n + 1}/${list.length}번째 사진 읽는 중…` : "사진 읽는 중…");
      const items = await readShot(f, (m) => status(list.length > 1 ? `${n + 1}/${list.length} · ${m}` : m));
      for (const it of items) {
        const existing = matchProduct(it, state.products);
        if (importRows.some((r) => (existing && r.existingId === existing.id) || (normName(r.brand) === normName(it.brand) && normName(r.name) === normName(it.name)))) continue;
        importRows.push({
          name: existing ? existing.name : it.name, brand: existing ? existing.brand || it.brand : it.brand, dose: it.dose, count: it.count, form: it.form, volume: it.volume,
          url: iherbSearchUrl(`${it.brand} ${it.name}`), iherbId: null, photo: it.photo,
          duplicate: !!existing, existingId: existing ? existing.id : null, fromShot: true
        });
        found++;
      }
    }
  } catch (e) {
    status("");
    fail(e);
    return;
  }
  status(found ? `${found}개 제품을 찾았어요. 아래에서 확인해주세요.` : "제품을 찾지 못했어요. 제품 이름이 보이게 다시 캡처해주세요.");
  renderImportRows();
}

// ---------- 앱이 닫혀 있을 때 알림 (Web Push) ----------
// The device subscribes with our public VAPID key; the server (Cloud Function)
// pushes a reminder at each meal time when something is still not marked.
function b64urlToBytes(s) {
  const pad = "=".repeat((4 - (s.length % 4)) % 4);
  const raw = atob((s + pad).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}
async function endpointId(endpoint) {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint));
  return [...new Uint8Array(h)].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
}
function pushSupported() {
  return !useEmulator && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
}
function isIos() { return /iphone|ipad|ipod/i.test(navigator.userAgent); }
function isStandalone() { return window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true; }

async function enablePush() {
  if (!pushSupported()) return false;
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64urlToBytes(vapidPublicKey) });
  const j = sub.toJSON();
  const id = await endpointId(j.endpoint);
  const uid = state.user.uid;
  await setDoc(doc(db, "users", uid, "push", id), {
    endpoint: j.endpoint, keys: { p256dh: j.keys.p256dh, auth: j.keys.auth },
    ua: navigator.userAgent.slice(0, 160), createdAt: serverTimestamp()
  });
  await setDoc(settingsRef(), { tz: deviceTimeZone() || "Asia/Seoul", updatedAt: serverTimestamp() }, { merge: true });
  localStorage.setItem("push", id);
  return true;
}

async function disablePush() {
  const id = localStorage.getItem("push");
  localStorage.removeItem("push");
  try {
    if (pushSupported()) {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (sub) await sub.unsubscribe();
    }
  } catch { /* already gone */ }
  if (id && state.user) await deleteDoc(doc(db, "users", state.user.uid, "push", id)).catch(() => {});
}

async function toggleNotify() {
  if (!("Notification" in window)) { toast("이 브라우저는 알림을 지원하지 않아요."); return; }
  if (isIos() && !isStandalone()) { toast("아이폰은 홈 화면에 추가한 Cho's Vitaday 앱에서만 알림을 켤 수 있어요."); return; }
  if (localStorage.getItem("notify") === "1" && Notification.permission === "granted") {
    localStorage.setItem("notify", "0");
    await disablePush();
    renderMe();
    return;
  }
  const perm = await Notification.requestPermission();
  localStorage.setItem("notify", perm === "granted" ? "1" : "0");
  if (perm !== "granted") { toast("알림이 차단되어 있어요. 브라우저 설정에서 허용해주세요."); renderMe(); return; }
  let push = false;
  try { push = await enablePush(); } catch (e) { console.warn(e); }
  renderMe();
  showReminder("알림이 켜졌어요", push
    ? "앱을 닫아도 아침·점심·저녁 복용 시간에 이렇게 알려드릴게요."
    : "앱이 열려 있을 때 복용 시간에 알려드릴게요.", "notify-test");
}

// ---------- notifications (while the app is open) ----------
function checkReminders() {
  if (!state.user || localStorage.getItem("notify") !== "1") return;
  // The server sends these when this device is subscribed; don't notify twice.
  if (localStorage.getItem("push")) return;
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  const now = new Date();
  const mins = now.getHours() * 60 + now.getMinutes();
  const day = epochDay(now);
  const t = mealTimes(state.settings);
  for (const m of MEALS) {
    // Due from the meal time until 30 minutes later, once per meal per day.
    if (mins < t[m.key] || mins >= t[m.key] + 30) continue;
    const flag = `notified_${day}_${m.key}`;
    if (localStorage.getItem(flag)) continue;
    const due = todayEntries().filter((e) => e.status === "PENDING" && e.meal === m.key);
    if (!due.length) continue;
    localStorage.setItem(flag, "1");
    showReminder(`${m.label} 영양제 드실 시간이에요`, due.map(entryName).join(", "), `meal-${m.key}`);
  }
}

async function showReminder(title, body, tag) {
  const opts = { body, tag, icon: "icons/icon-192.png", badge: "icons/badge-96.png" };
  try {
    const reg = "serviceWorker" in navigator ? await navigator.serviceWorker.getRegistration() : null;
    if (reg) { await reg.showNotification(title, opts); return; }
  } catch { /* fall back below */ }
  try { new Notification(title, opts); } catch { /* some mobile browsers only allow SW notifications */ }
}

// ---------- data subscriptions ----------
function subscribe(uid) {
  const today = epochDay();
  unsubs.push(onSnapshot(doc(db, "users", uid, "meta", "settings"), (s) => {
    state.settings = s.exists() ? s.data() : {};
    if (!tzChecked) { tzChecked = true; syncTimeZone(); }
    renderAutoToggle();
    renderAll();
    runAutoFill();
  }, fail));
  unsubs.push(onSnapshot(doc(db, "config", "admins"), (s) => {
    state.adminUids = s.exists() && Array.isArray(s.data().uids) ? s.data().uids : [];
    renderAll();
  }, fail));
  unsubs.push(onSnapshot(collection(db, "sets"), (s) => {
    state.sets = s.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => (a.title || "").localeCompare(b.title || "", "ko"));
    renderAll();
  }, fail));
  // Not worth an error message: without it the links simply carry no code.
  unsubs.push(onSnapshot(doc(db, "config", "promo"), (s) => { state.promos = s.exists() ? s.data().codes || [] : []; renderAll(); }, (e) => console.warn(e)));
  unsubs.push(onSnapshot(collection(db, "products"), (s) => {
    state.products = s.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => (a.brand + a.name).localeCompare(b.brand + b.name, "ko"));
    renderAll();
  }, fail));
  unsubs.push(onSnapshot(collection(db, "users", uid, "items"), (s) => {
    state.items = s.docs.map((d) => ({ id: d.id, ...d.data() }));
    state.itemsLoaded = true;
    migrateStock();
    runAutoFill();
    renderAll();
  }, fail));
  // Metadata changes too: a family that was just created or joined is used only once the
  // server has it, or reading its inventory would be refused for a moment.
  unsubs.push(onSnapshot(query(collection(db, "families"), where("members", "array-contains", uid)), { includeMetadataChanges: true }, (s) => {
    if (s.metadata.hasPendingWrites) return;
    const d = s.docs[0];
    const fam = d ? { id: d.id, ...d.data() } : null;
    const changed = !state.familyLoaded || (state.family ? state.family.id : null) !== (fam ? fam.id : null);
    state.family = fam;
    state.familyLoaded = true;
    if (changed) subscribeFamilyData();
    renderAll();
  }, fail));
  unsubs.push(onSnapshot(query(collection(db, "users", uid, "logs"), where("day", ">=", today - 6)), (s) => {
    const logs = {};
    s.docs.forEach((d) => { const v = d.data(); logs[v.day + "_" + (v.key || "ex-" + v.itemId)] = v.status; });
    state.logs = logs;
    const first = !state.logsLoaded;
    state.logsLoaded = true;
    renderAll();
    runAutoFill();
    if (first && state.tab === "me") loadHistory();
  }, fail));
  unsubs.push(onSnapshot(doc(db, "config", "rotation"), (s) => {
    state.plan = s.exists() && validPlan(s.data()) ? s.data() : null;
    state.planLoaded = true;
    renderRotation();
  }, fail));
  unsubs.push(onSnapshot(doc(db, "users", uid, "meta", "cycle"), (s) => {
    state.cycle = s.exists() ? s.data() : null;
    state.cycleLoaded = true;
    migrateStock();
    runAutoFill();
    renderAll();
  }, fail));
}
// Counts used to live on the cycle (estimated by date) and on each schedule item.
// Move them into 재고 once, without overwriting counts that are already there.
let migrated = false;
async function migrateStock() {
  if (migrated || !state.user || !state.familyLoaded || !state.cycleLoaded || !state.inventoryLoaded || !state.itemsLoaded) return;
  migrated = true;
  const uid = state.user.uid;
  const today = epochDay();
  const batch = writeBatch(db);
  let writes = 0;
  const cy = state.cycle;
  if (cy && cy.stock) {
    const use = dailyUse(allItems(cy));
    for (const [pid, entry] of Object.entries(cy.stock)) {
      if (invCount(pid) !== null) continue;
      batch.set(invDoc(pid), { count: remaining(entry, use[pid] || 0, today) ?? 0, updatedAt: serverTimestamp() }, { merge: true });
      writes++;
    }
    batch.update(doc(db, "users", uid, "meta", "cycle"), { stock: deleteField() });
    writes++;
  }
  for (const it of state.items) {
    if (!it.productId || typeof it.stockCount !== "number" || invCount(it.productId) !== null) continue;
    batch.set(invDoc(it.productId), { count: it.stockCount, updatedAt: serverTimestamp() }, { merge: true });
    writes++;
  }
  if (writes) { try { await batch.commit(); } catch (e) { console.error(e); } }
}

function unsubscribeAll() {
  tzChecked = false;
  unsubs.forEach((u) => u());
  unsubs = [];
  famUnsubs.forEach((u) => u());
  famUnsubs = [];
}

// ---------- events ----------
function wire() {
  $("#googleLogin").addEventListener("click", async () => {
    try { await signInWithGoogle(); } catch (e) {
      if (e && e.code === "auth/popup-closed-by-user") return;
      if (e && e.code === "auth/unauthorized-domain") toast("이 주소는 로그인 허용 목록에 없어요. Firebase 콘솔의 승인된 도메인을 확인해주세요.");
      else fail(e);
    }
  });
  document.querySelectorAll("[data-test-user]").forEach((b) => b.addEventListener("click", () => {
    const [sub, email, name] = b.dataset.testUser.split("|");
    signInTestUser(sub, email, name).catch(fail);
  }));
  document.querySelectorAll(".tab-btn").forEach((b) => b.addEventListener("click", () => switchTab(b.dataset.tab)));
  window.addEventListener("popstate", (e) => {
    if (skipPop > 0) { skipPop--; return; }
    if (!state.user) return;
    if (!$("#scrim").hidden) { closeSheet(); return; }
    const st = e.state || {};
    // A sheet that was already closed by its own buttons left an entry behind: skip it.
    if (st.sheet) { history.back(); return; }
    switchTab(st.tab || "today", { fromHistory: true });
  });
  $("#importOpen").addEventListener("click", openImportSheet);
  $("#shotOpen").addEventListener("click", openShotSheet);
  $("#nickSave").addEventListener("click", saveNickname);
  $("#copyAppLink").addEventListener("click", copyAppLink);
  $("#inviteApp").addEventListener("click", inviteToApp);
  $("#nickInput").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); saveNickname(); } });
  $("#familyCard").addEventListener("click", (e) => {
    const t = e.target.closest("button");
    if (!t) return;
    if (t.id === "famCreate") createFamily();
    else if (t.id === "famJoin") joinFamily();
    else if (t.id === "famLeave") leaveFamily();
    else if (t.id === "famCopy") copyFamilyCode(false);
    else if (t.id === "famShare") copyFamilyCode(true);
  });
  $("#extraAdd").addEventListener("click", openProductPicker);
  $("#invRestock").addEventListener("click", () => openRestockSheet());
  $("#tripOpen").addEventListener("click", openTrip);
  for (const id of ["#promoCard", "#promoToday"]) $(id).addEventListener("click", (e) => {
    if (e.target.closest("#promoGo")) { promoOpen = true; switchTab("inventory"); renderPromo(); return; }
    const p = e.target.closest("[data-promo-copy]") && promoNow();
    if (p) copyText(p.code, `${p.code} 코드를 복사했어요.`);
  });
  $("#notifyOpts").addEventListener("click", (e) => {
    const b = e.target.closest("[data-again]");
    if (!b) return;
    const n = Number(b.dataset.again);
    saveNotifyOption({ remindAgain: n }, n ? `안 먹은 게 있으면 ${n === 60 ? "1시간" : n + "분"} 뒤에 한 번 더 알려드릴게요.` : "한 번 더 알림을 껐어요.");
  });
  $("#sheetBody").addEventListener("click", (e) => { if (e.target.id === "tripCopy") copyTrip(); });
  // Stop listening first, or the listeners fire permission errors once auth is gone.
  $("#logout").addEventListener("click", () => { unsubscribeAll(); logOut(); });
  $("#productSearch").addEventListener("input", (e) => { state.productQuery = e.target.value; renderProducts(); });

  $("#claimAdmin").addEventListener("click", async () => {
    try {
      await setDoc(doc(db, "config", "admins"), { uids: [state.user.uid] });
      toast("관리자로 등록됐어요.");
    } catch (e) { fail(e); }
  });

  $("#notifyBtn").addEventListener("click", () => { toggleNotify().catch(fail); });

  document.addEventListener("change", (e) => {
    if (e.target.matches && e.target.matches("[data-meal-time]")) saveMealTime(e.target);
  });
  restoreMeFolds();
  document.addEventListener("toggle", (e) => {
    if (e.target.dataset && e.target.dataset.meFold) {
      saveMeFolds();
      if (e.target.open && e.target.dataset.meFold === "history") loadHistory();
      return;
    }
    const key = e.target.dataset && e.target.dataset.fold;
    if (!key || $("#productSearch").value.trim()) return;
    if (e.target.open) openFolds.add(key); else openFolds.delete(key);
  }, true);

  document.addEventListener("click", (e) => {
    if (handleEditorClick(e) || handleSetupClick(e) || handleRestockClick(e) || handleSetClick(e) || handleMealEditClick(e) || handleHistoryClick(e)) return;
    const me = e.target.closest("[data-meal-edit]");
    if (me) { openMealEdit(me.dataset.mealEdit); return; }
    const pace = e.target.closest("[data-pace]");
    if (pace) { setCyclePace(pace.dataset.pace); return; }
    const t = e.target.closest(".meal-chip,[data-take-all],[data-take-section],#autoToggle,#autoSet,[data-take],[data-skip],[data-undo],[data-edit-item],[data-adopt],[data-edit-product],[data-close-sheet],[data-delete-item],[data-delete-product],[data-photo-clear],[data-import-remove],.day-chip,#importParse,#importSave,#rotEdit,#rotStart,#cyStock,#cyNext,#cyReset,#cyConfirm,[data-restock],[data-goto],[data-pick-product],[data-inv-edit],[data-inv-delete],[data-reset-open],#resetConfirm");
    if (!t) return;
    if (t.classList.contains("meal-chip")) {
      t.classList.toggle("on");
      t.setAttribute("aria-pressed", t.classList.contains("on"));
    } else if ("takeAll" in t.dataset) takePending(null);
    else if (t.dataset.takeSection) takePending(t.dataset.takeSection);
    else if (t.id === "autoToggle") openAutoSheet();
    else if (t.id === "autoSet") setAutoMode(t.dataset.on === "1");
    else if (t.dataset.take) setStatus(t.dataset.take, "TAKEN");
    else if (t.dataset.skip) setStatus(t.dataset.skip, "SKIPPED");
    else if (t.dataset.undo) setStatus(t.dataset.undo, null);
    else if (t.dataset.editItem) openItemSheet(t.dataset.editItem);
    else if (t.dataset.adopt) openItemSheet(null, t.dataset.adopt);
    else if (t.dataset.editProduct) openProductSheet(t.dataset.editProduct);
    else if ("closeSheet" in t.dataset) closeSheet();
    else if (t.dataset.deleteItem) {
      if (!confirm("이 영양제를 추가 영양제에서 뺄까요? 재고 개수는 그대로 남아요.")) return;
      deleteDoc(doc(db, "users", state.user.uid, "items", t.dataset.deleteItem)).then(() => { closeSheet(); toast("삭제했어요."); }, fail);
    } else if (t.dataset.deleteProduct) {
      if (!confirm("공용 목록에서 삭제하면 모든 사용자에게서 사라져요. 삭제할까요?")) return;
      deleteDoc(doc(db, "products", t.dataset.deleteProduct)).then(() => { closeSheet(); toast("공용 목록에서 삭제했어요."); }, fail);
    } else if ("photoClear" in t.dataset) {
      sheetPhoto = null;
      $("#photoPreview").innerHTML = "<span>사진 없음</span>";
      t.remove();
    } else if (t.dataset.importRemove) {
      importRows.splice(parseInt(t.dataset.importRemove, 10), 1);
      renderImportRows();
    } else if (t.classList.contains("day-chip")) {
      t.classList.toggle("on");
      t.setAttribute("aria-pressed", t.classList.contains("on"));
    } else if (t.id === "importParse") parseImport();
    else if (t.id === "importSave") saveImport();
    else if (t.id === "rotEdit") openRotationEditor();
    else if (t.id === "rotStart") startFirstCycle();
    else if (t.id === "cyStock") openStockSheet();
    else if ("restock" in t.dataset) openRestockSheet(t.dataset.restock || undefined);
    else if (t.dataset.goto) switchTab(t.dataset.goto);
    else if (t.dataset.pickProduct) openItemSheet(null, t.dataset.pickProduct);
    else if (t.dataset.invEdit) openInventoryEdit([t.dataset.invEdit]);
    else if (t.dataset.invDelete) deleteInventory(t.dataset.invDelete);
    else if (t.dataset.resetOpen) openResetSheet(t.dataset.resetOpen);
    else if (t.id === "resetConfirm") runReset(t.dataset.reset);
    else if (t.id === "cyNext") openCycleSetup(nextCycle(state.plan, state.cycle).methodIndex);
    else if (t.id === "cyReset") resetCycle();
    else if (t.id === "cyConfirm") confirmCycle();
  });

  document.addEventListener("submit", (e) => {
    e.preventDefault();
    if (e.target.id === "itemForm") saveItemForm(e.target);
    else if (e.target.id === "productForm") saveProductForm(e.target);
    else if (e.target.id === "planForm") savePlan();
    else if (e.target.id === "stockForm") saveStock(e.target);
    else if (e.target.id === "restockForm") saveRestock();
    else if (e.target.id === "setForm") saveSet();
    else if (e.target.id === "setAddForm") saveSetAdd(e.target);
  });

  document.addEventListener("change", (e) => {
    const t = e.target;
    if (handleEditorChange(t) || handleRestockChange(t) || handleTripChange(t)) return;
    if (t.id === "promoAlert") { saveNotifyOption({ promoAlert: t.checked }, t.checked ? "새 할인 코드가 뜨면 알려드릴게요." : "할인 코드 알림을 껐어요."); return; }
    if (t.id === "lowAlert") { saveNotifyOption({ lowAlert: t.checked }, t.checked ? "재고가 줄면 알려드릴게요." : "재고 알림을 껐어요."); return; }
    // 세트 추가 sheet: picking a numbered combination checks exactly that group (plus 항상 같이).
    if (t.name === "setOpt" && t.closest("#setAddForm")) {
      const n = parseInt(t.value, 10);
      const form = t.closest("#setAddForm");
      const set = state.sets.find((x) => x.id === form.dataset.set);
      if (set) setChoice[set.id] = n;
      form.querySelectorAll("[data-set-pick]").forEach((c) => {
        const o = parseInt(c.dataset.opt, 10) || 0;
        c.checked = !c.hasAttribute("data-blocked") && (o === 0 || o === n);
      });
      form.querySelectorAll("[data-sheet-opt]").forEach((b) => b.classList.toggle("on", parseInt(b.dataset.sheetOpt, 10) === n));
      return;
    }
    if (t.matches("[data-photo-input]")) {
      handlePhotoInput(t, (data) => {
        sheetPhoto = data;
        $("#photoPreview").innerHTML = `<img alt="" src="${data}">`;
      });
    } else if (t.id === "shotFile") {
      handleShotFiles(t.files);
      t.value = "";
    } else if (t.matches("[data-import-photo]")) {
      const i = parseInt(t.dataset.importPhoto, 10);
      handlePhotoInput(t, (data) => { importRows[i].photo = data; renderImportRows(); });
    }
  });

  document.addEventListener("input", (e) => {
    const t = e.target;
    if (handleEditorInput(t) || handleSetInput(t) || handleMealEditInput(t)) return;
    if (t.id === "pickSearch") renderProductPicker(t.value);
    else if (t.dataset.imp) {
      const row = importRows[parseInt(t.closest(".import-row").dataset.index, 10)];
      row[t.dataset.imp] = t.dataset.imp === "count" ? (parseInt(t.value, 10) || null) : t.value;
      if (t.dataset.imp === "name") t.classList.toggle("need", !!row.needsName && !t.value.trim());
    }
  });

  $("#scrim").addEventListener("click", (e) => { if (e.target.id === "scrim") closeSheet(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("#scrim").hidden) closeSheet(); });
}

// ---------- boot ----------
function boot() {
  if (!isConfigured) { showScreen("screenSetup"); return; }
  initFirebase();
  wire();
  renderLogin();
  try { const t = localStorage.getItem("tab"); if (t) state.tab = t; } catch { /* ignore */ }
  watchAuth((user) => {
    unsubscribeAll();
    state.user = user;
    state.adminUids = null;
    state.products = []; state.sets = []; state.items = []; state.logs = {}; state.plan = null; state.planLoaded = false; state.cycle = null; state.cycleLoaded = false;
    state.itemsLoaded = false; state.inventory = {}; state.inventoryLoaded = false; state.logsLoaded = false; state.settings = null;
    state.family = null; state.familyLoaded = false; state.familyStatus = {};
    historyState.logs = null; historyState.loadedAt = 0; historyState.loading = false;
    migrated = false;
    if (!user) { closeSheet(); showScreen("screenLogin"); return; }
    showScreen("screenApp");
    switchTab(state.tab, { fromHistory: navStarted });
    if (!navStarted) { history.replaceState({ tab: state.tab }, ""); navStarted = true; }
    subscribe(user.uid);
  });
  readNotificationLink();
  if ("serviceWorker" in navigator) navigator.serviceWorker.addEventListener("message", (e) => {
    if (!e.data || e.data.type !== "notification") return;
    fromNotification = { take: e.data.take || null, tab: e.data.tab || "" };
    runFromNotification();
  });
  setInterval(checkReminders, 20000);
  setInterval(() => { if (state.user) { renderHeader(); renderToday(); runAutoFill(); } }, 60000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden && state.user) { syncTimeZone(); renderHeader(); renderToday(); runAutoFill(); } });
  if ("serviceWorker" in navigator && !useEmulator) navigator.serviceWorker.register("sw.js").catch(() => {});
}

boot();

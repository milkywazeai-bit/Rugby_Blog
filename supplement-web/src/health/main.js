// Vitaday Health: a daily health log built on Vitaday's account, family and supplement data.
import {
  collection, doc, onSnapshot, setDoc, deleteDoc, addDoc, query, where, orderBy, writeBatch,
  serverTimestamp, increment
} from "firebase/firestore";
import { initFirebase, isConfigured, useEmulator, watchAuth, signInWithGoogle, signInTestUser, logOut } from "../firebase.js";
import { dayEntries, mealTimes, MEALS } from "../schedule.js";
import { validPlan, methodIndexOf } from "../rotation.js";
import { monthGrid } from "../history.js";
import { VITALS, vitalByKey, cleanVital, fmtVital, seriesOf, latestOf, changeOver, bpLevel } from "./vitals.js";
import { MOODS, BOWELS, SYMPTOMS, cleanCheckin, filledParts, averages } from "./checkin.js";
import { lineChart } from "./chart.js";

let db;
const state = {
  user: null, tab: "today",
  checkins: {}, checkinsLoaded: false,
  vitals: [], vitalsLoaded: false,
  products: [], items: [], cycle: null, plan: null, settings: null, logs: {}, family: null,
  famStatus: {}, recView: "vitals", calMonth: 0, calDay: null
};
let unsubs = [], famUnsubs = [];

const $ = (s) => document.querySelector(s);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const epochDay = (d = new Date()) => Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000);
const dayDate = (day) => new Date(day * 86400000);
const fmtDay = (day) => { const d = dayDate(day); return `${d.getUTCMonth() + 1}월 ${d.getUTCDate()}일`; };
const fmtNum = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(1));
const productById = (id) => state.products.find((p) => p.id === id) || null;

let toastTimer;
function toast(msg) {
  const el = $("#toast");
  el.textContent = msg; el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 2600);
}
function fail(e) {
  console.error(e);
  if (e && e.code === "unavailable") toast("인터넷 연결을 확인해주세요. 연결되면 자동으로 저장돼요.");
  else toast("문제가 생겼어요: " + (e && e.message ? e.message : "알 수 없는 오류"));
}
function showScreen(name) { for (const id of ["screenSetup", "screenLogin", "screenApp"]) $("#" + id).hidden = id !== name; }

// ---------- navigation (phone back key behaves like a native app) ----------
const TABS = ["today", "records", "supps", "family", "me"];
let navStarted = false, skipPop = 0;
function switchTab(tab, opts = {}) {
  if (!TABS.includes(tab)) tab = "today";
  if (!opts.fromHistory) {
    if (!navStarted) { history.replaceState({ tab }, ""); navStarted = true; }
    else if (tab !== state.tab) history.pushState({ tab }, "");
  }
  state.tab = tab;
  document.querySelectorAll(".tab-btn").forEach((b) => b.classList.toggle("on", b.dataset.tab === tab));
  document.querySelectorAll(".panel").forEach((p) => { p.hidden = p.dataset.panel !== tab; });
  try { localStorage.setItem("hTab", tab); } catch {}
  window.scrollTo(0, 0);
  renderAll();
}
function openSheet(title, html) {
  if ($("#scrim").hidden) history.pushState({ tab: state.tab, sheet: true }, "");
  $("#sheetTitle").textContent = title;
  $("#sheetBody").innerHTML = html;
  $("#scrim").hidden = false;
  document.body.classList.add("sheet-open");
}
function closeSheet() {
  if (!$("#scrim").hidden && history.state && history.state.sheet) { skipPop++; history.back(); }
  $("#scrim").hidden = true;
  $("#sheetBody").innerHTML = "";
  document.body.classList.remove("sheet-open");
}

// ---------- today: check-in ----------
function todayCheckin() { return state.checkins[epochDay()] || null; }
let checkinDraft = null, checkinTimer, editing = false;
function draft() {
  if (!checkinDraft) checkinDraft = { symptoms: [], ...(todayCheckin() || {}) };
  return checkinDraft;
}
function saveCheckinSoon() {
  editing = true;
  clearTimeout(checkinTimer);
  checkinTimer = setTimeout(saveCheckin, 500);
}
async function saveCheckin() {
  const day = epochDay();
  const data = cleanCheckin(draft(), day);
  const ref = doc(db, "users", state.user.uid, "checkins", String(day));
  editing = false;
  // Offline the write stays queued; the local copy updates right away either way.
  setDoc(ref, { ...data, updatedAt: serverTimestamp() }).catch(fail);
}

function renderCheckin() {
  const c = draft();
  const parts = filledParts(c);
  const chip = (attr, val, label, on) => `<button type="button" class="ci-chip${on ? " on" : ""}" ${attr}="${esc(val)}">${label}</button>`;
  $("#checkinCard").innerHTML = `<div class="h-card">
    <div class="h-card-head"><strong>오늘 체크인</strong><span class="chip${parts === 5 ? " taken" : ""}">${parts}/5</span></div>
    <div class="ci-row"><span class="ci-label">컨디션</span><div class="ci-scale">${[1, 2, 3, 4, 5].map((n) => chip("data-ci-cond", n, n, c.condition === n)).join("")}</div></div>
    <div class="ci-row"><span class="ci-label">기분</span><div class="ci-moods">${MOODS.map((m) => `<button type="button" class="ci-mood${c.mood === m.key ? " on" : ""}" data-ci-mood="${m.key}" aria-label="${m.label}" title="${m.label}">${m.emoji}</button>`).join("")}</div></div>
    <div class="ci-row"><span class="ci-label">수면</span><div class="ci-step"><button type="button" class="step-btn" data-ci-step="sleepH" data-d="-0.5">−</button><span class="ci-val">${c.sleepH !== undefined ? fmtNum(c.sleepH) + "시간" : "—"}</span><button type="button" class="step-btn" data-ci-step="sleepH" data-d="0.5">+</button></div></div>
    <div class="ci-row"><span class="ci-label">물</span><div class="ci-step"><button type="button" class="step-btn" data-ci-step="water" data-d="-1">−</button><span class="ci-val">${c.water !== undefined ? c.water + "컵" : "—"}</span><button type="button" class="step-btn" data-ci-step="water" data-d="1">+</button></div></div>
    <div class="ci-row"><span class="ci-label">배변</span><div class="ci-chips">${BOWELS.map((b) => chip("data-ci-bowel", b.key, b.label, c.bowel === b.key)).join("")}</div></div>
    <details class="ci-more"${(c.symptoms || []).length || c.note ? " open" : ""}>
      <summary>증상·메모 ${(c.symptoms || []).length ? `<span class="chip low">${c.symptoms.length}</span>` : ""}</summary>
      <div class="ci-chips wrap">${SYMPTOMS.map((s) => chip("data-ci-sym", s, s, (c.symptoms || []).includes(s))).join("")}</div>
      <textarea id="ciNote" maxlength="200" rows="2" placeholder="오늘 몸 상태 메모 (선택)">${esc(c.note || "")}</textarea>
    </details>
    <p class="fine">누르는 대로 자동 저장돼요.</p>
  </div>`;
}

function handleCheckinClick(t) {
  const c = draft();
  if (t.dataset.ciCond) c.condition = parseInt(t.dataset.ciCond, 10);
  else if (t.dataset.ciMood) c.mood = c.mood === t.dataset.ciMood ? undefined : t.dataset.ciMood;
  else if (t.dataset.ciBowel) c.bowel = c.bowel === t.dataset.ciBowel ? undefined : t.dataset.ciBowel;
  else if (t.dataset.ciSym) {
    const s = t.dataset.ciSym, list = c.symptoms || [];
    c.symptoms = list.includes(s) ? list.filter((x) => x !== s) : [...list, s];
  } else if (t.dataset.ciStep) {
    const k = t.dataset.ciStep, d = parseFloat(t.dataset.d);
    // First tap: sleep starts from a typical 7 hours, water from the first cup.
    if (c[k] === undefined) c[k] = k === "sleepH" ? 7 : Math.max(0, d);
    else c[k] = Math.max(0, Math.min(k === "sleepH" ? 24 : 30, c[k] + d));
  } else return false;
  const open = $("#checkinCard details.ci-more") && $("#checkinCard details.ci-more").open;
  renderCheckin();
  if (open) $("#checkinCard details.ci-more").open = true;
  saveCheckinSoon();
  return true;
}

// ---------- supplements (read Vitaday data, check off today's doses) ----------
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
function invDoc(pid) {
  return state.family ? doc(db, "families", state.family.id, "inventory", pid) : doc(db, "users", state.user.uid, "inventory", pid);
}
function cycleExtra() {
  const cy = state.cycle;
  if (!cy) return {};
  const idx = state.plan ? methodIndexOf(state.plan, cy) : (cy.methodIndex || 0);
  const planned = state.plan ? state.plan.methods.find((x) => x.id === cy.methodId) : null;
  return { cycleCode: `${idx + 1}-${cy.round || 1}`, cycleTitle: planned ? planned.title : (cy.title || "") };
}
async function setDose(key, take) {
  const day = epochDay();
  const e = todayEntries().find((x) => x.key === key);
  if (!e) return;
  const prev = state.logs[day + "_" + key];
  const batch = writeBatch(db);
  const ref = doc(db, "users", state.user.uid, "logs", `${day}_${key}`);
  if (take) {
    batch.set(ref, {
      day, key, kind: e.kind, productId: e.productId || null, name: entryName(e), amount: e.amount, status: "TAKEN", at: serverTimestamp(),
      ...(e.kind === "cycle" ? cycleExtra() : {})
    });
    if (prev !== "TAKEN" && e.productId) batch.set(invDoc(e.productId), { count: increment(-e.amount), updatedAt: serverTimestamp() }, { merge: true });
  } else {
    batch.delete(ref);
    if (prev === "TAKEN" && e.productId) batch.set(invDoc(e.productId), { count: increment(e.amount), updatedAt: serverTimestamp() }, { merge: true });
  }
  try { await batch.commit(); } catch (err) { fail(err); }
}

function suppProgress() {
  const es = todayEntries();
  return { done: es.filter((e) => e.status === "TAKEN").length, total: es.length };
}
function renderTodaySupp() {
  const { done, total } = suppProgress();
  const pct = total ? Math.round((done / total) * 100) : 0;
  $("#todaySupp").innerHTML = `<button type="button" class="h-card h-link" data-go="supps">
    <div class="h-card-head"><strong>오늘 영양제</strong><span class="chip${total && done === total ? " taken" : ""}">${total ? `${done}/${total}` : "없음"}</span></div>
    ${total ? `<div class="bar"><span style="width:${pct}%"></span></div><p class="fine">${done === total ? "오늘 영양제를 다 챙겼어요 👏" : `${total - done}개 남았어요. 눌러서 체크하기`}</p>` : `<p class="fine">Cho's Vitaday에서 영양제를 등록하면 여기에 나와요.</p>`}
  </button>`;
}
function renderSupps() {
  const es = todayEntries();
  if (!es.length) {
    $("#suppList").innerHTML = `<div class="empty"><strong>오늘 먹을 영양제가 없어요.</strong><span>Cho's Vitaday에서 유산균 사이클이나 추가 영양제를 등록해 보세요.</span></div>`;
    return;
  }
  $("#suppList").innerHTML = MEALS.map((m) => {
    const list = es.filter((e) => e.meal === m.key);
    if (!list.length) return "";
    return `<div class="h-card"><div class="h-card-head"><strong>${m.label}</strong><span class="chip">${list.filter((e) => e.status === "TAKEN").length}/${list.length}</span></div>
      ${list.map((e) => {
        const p = e.productId ? productById(e.productId) : null;
        const taken = e.status === "TAKEN";
        return `<div class="supp-row${taken ? " done" : ""}">
          ${p && /^data:image\//.test(p.photo || "") ? `<img class="opt-photo" alt="" src="${p.photo}">` : `<span class="opt-photo ph"></span>`}
          <span class="opt-text">${p && p.brand ? `<span class="opt-brand">${esc(p.brand)}</span>` : ""}<span class="opt-name">${esc(entryName(e))}</span><span class="fine">${fmtNum(e.amount)}개${e.status === "SKIPPED" ? " · 건너뜀" : ""}</span></span>
          <button type="button" class="btn-small${taken ? "" : " primary"}" data-dose="${esc(e.key)}" data-take="${taken ? "0" : "1"}">${taken ? "취소" : "먹음"}</button>
        </div>`;
      }).join("")}</div>`;
  }).join("");
}

// ---------- vitals ----------
function openVitalSheet(type = "weight") {
  const def = vitalByKey(type);
  const last = latestOf(state.vitals, type);
  openSheet("수치 기록", `<form id="vitalForm">
    <div class="seg vital-seg" role="group">${VITALS.map((v) => `<button type="button" class="${v.key === type ? "on" : ""}" data-vital-type="${v.key}">${v.label}</button>`).join("")}</div>
    <div class="vital-inputs">
      ${def.pair
        ? `<label class="field"><span>수축기(위)</span><input id="v1" type="number" inputmode="numeric" step="1" placeholder="${last ? last.v1 : 120}" required></label>
           <label class="field"><span>이완기(아래)</span><input id="v2" type="number" inputmode="numeric" step="1" placeholder="${last ? last.v2 : 80}" required></label>`
        : `<label class="field"><span>${def.label} (${def.unit})</span><input id="v1" type="number" inputmode="decimal" step="${def.step}" placeholder="${last ? last.v1 : ""}" required></label>`}
    </div>
    <label class="field"><span>측정 시각</span><input id="vAt" type="datetime-local" value="${localDateTime(new Date())}"></label>
    <div class="sheet-actions"><button type="button" class="btn-secondary" data-close-sheet>취소</button><button type="submit" class="btn-primary" data-type="${type}">저장</button></div>
  </form>`);
  setTimeout(() => { const i = $("#v1"); if (i) i.focus(); }, 50);
}
function localDateTime(d) {
  const p = (n) => (n < 10 ? "0" : "") + n;
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
async function saveVital(form) {
  const type = form.querySelector("[type=submit]").dataset.type;
  const at = $("#vAt").value ? new Date($("#vAt").value).getTime() : Date.now();
  const rec = cleanVital({ type, v1: $("#v1").value, v2: $("#v2") ? $("#v2").value : undefined, at });
  if (!rec) { toast("숫자를 다시 확인해주세요."); return; }
  try {
    await addDoc(collection(db, "users", state.user.uid, "vitals"), { ...rec, day: epochDay(new Date(at)), createdAt: serverTimestamp() });
    closeSheet();
    toast(`${vitalByKey(type).label} ${fmtVital(rec)} 기록했어요.`);
  } catch (e) { fail(e); }
}

function vitalSummary(v) {
  const last = latestOf(state.vitals, v.key);
  if (!last) return "";
  const ch = changeOver(state.vitals, v.key, 30);
  const extra = v.key === "bp" ? `<span class="chip">${bpLevel(last.v1, last.v2)}</span>` : ch !== null && ch !== 0 ? `<span class="fine">30일 ${ch > 0 ? "+" : ""}${fmtNum(ch)}</span>` : "";
  return `<button type="button" class="vital-tile" data-vital-open="${v.key}"><span class="vt-label">${v.label}</span><span class="vt-val">${esc(fmtVital(last))}</span>${extra}</button>`;
}
function renderTodayVitals() {
  const tiles = VITALS.map(vitalSummary).filter(Boolean);
  $("#todayVitals").innerHTML = `<div class="h-card">
    <div class="h-card-head"><strong>몸 수치</strong><button type="button" class="btn-small primary" data-vital-add="weight">+ 기록</button></div>
    ${tiles.length ? `<div class="vital-grid">${tiles.join("")}</div>` : `<p class="fine">체중, 혈압, 혈당 같은 수치를 기록하면 변화를 그래프로 볼 수 있어요.</p>`}
  </div>`;
}
function renderRecVitals() {
  const cards = VITALS.map((v) => {
    const s = seriesOf(state.vitals, v.key);
    if (!s.length) return "";
    const pts = s.slice(-60).map((r) => ({ x: r.at, y: r.v1, ...(v.pair ? { y2: r.v2 } : {}) }));
    const recent = s.slice(-5).reverse();
    return `<div class="h-card" id="vital-${v.key}">
      <div class="h-card-head"><strong>${v.label}</strong><button type="button" class="btn-small" data-vital-add="${v.key}">+ 기록</button></div>
      ${lineChart(pts, { unit: v.unit })}
      <div class="vital-list">${recent.map((r) => `<div class="vl-row"><span>${esc(fmtWhen(r.at))}</span><strong>${esc(fmtVital(r))}</strong><button type="button" class="link-x" data-vital-del="${esc(r.id)}" aria-label="삭제">삭제</button></div>`).join("")}</div>
    </div>`;
  }).join("");
  $("#recVitals").innerHTML = (cards || `<div class="empty"><strong>아직 기록한 수치가 없어요.</strong><span>체중이나 혈압부터 기록해 보세요.</span></div>`) +
    `<button type="button" class="btn-primary wide add-btn" data-vital-add="weight">+ 수치 기록</button>`;
}
function fmtWhen(ms) {
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
}

// ---------- check-in calendar ----------
function condClass(c) { return c && c.condition ? "cd-" + c.condition : c ? "cd-0" : ""; }
function renderRecCheckins() {
  const now = new Date();
  const base = new Date(now.getFullYear(), now.getMonth() + state.calMonth, 1);
  const g = monthGrid(base.getFullYear(), base.getMonth() + 1);
  const today = epochDay();
  const list = Object.values(state.checkins);
  const last7 = averages(list.filter((c) => c.day > today - 7));
  const last30 = averages(list.filter((c) => c.day > today - 30));
  const sel = state.calDay ?? today;
  const c = state.checkins[sel];
  const mood = c && MOODS.find((m) => m.key === c.mood);
  const bowel = c && BOWELS.find((b) => b.key === c.bowel);
  $("#recCheckins").innerHTML = `<div class="h-card">
      <div class="avg-row">
        <div><span class="fine">7일 평균 컨디션</span><strong>${last7.condition ?? "—"}</strong></div>
        <div><span class="fine">7일 평균 수면</span><strong>${last7.sleepH !== null ? last7.sleepH + "시간" : "—"}</strong></div>
        <div><span class="fine">30일 체크인</span><strong>${last30.days}일</strong></div>
      </div>
    </div>
    <div class="h-card">
      <div class="cal-head"><button type="button" class="btn-small" data-cal="-1">‹</button><strong>${base.getFullYear()}년 ${base.getMonth() + 1}월</strong><button type="button" class="btn-small" data-cal="1"${state.calMonth >= 0 ? " disabled" : ""}>›</button></div>
      <div class="cal-grid">${["월", "화", "수", "목", "금", "토", "일"].map((d) => `<span class="cal-dow">${d}</span>`).join("")}
        ${g.rows.flat().map((d) => d === null ? `<span></span>` : `<button type="button" class="cal-cell ${condClass(state.checkins[d])}${d === today ? " today" : ""}${d === sel ? " sel" : ""}" data-cal-day="${d}"${d > today ? " disabled" : ""}>${dayDate(d).getUTCDate()}</button>`).join("")}
      </div>
      <div class="cal-legend"><span class="cd-1"></span>힘듦 <span class="cd-3"></span>보통 <span class="cd-5"></span>아주 좋음</div>
    </div>
    <div class="h-card">
      <div class="h-card-head"><strong>${fmtDay(sel)}</strong></div>
      ${c ? `<div class="day-detail">
        ${c.condition ? `<span>컨디션 <strong>${c.condition}/5</strong></span>` : ""}
        ${mood ? `<span>기분 <strong>${mood.emoji} ${mood.label}</strong></span>` : ""}
        ${c.sleepH !== undefined ? `<span>수면 <strong>${fmtNum(c.sleepH)}시간</strong></span>` : ""}
        ${c.water !== undefined ? `<span>물 <strong>${c.water}컵</strong></span>` : ""}
        ${bowel ? `<span>배변 <strong>${bowel.label}</strong></span>` : ""}
        ${(c.symptoms || []).length ? `<span>증상 <strong>${c.symptoms.map(esc).join(", ")}</strong></span>` : ""}
        ${c.note ? `<p class="fine">${esc(c.note)}</p>` : ""}
      </div>` : `<p class="fine">이 날은 체크인 기록이 없어요.</p>`}
    </div>`;
}
function renderRecords() {
  document.querySelectorAll("[data-rec-view]").forEach((b) => b.classList.toggle("on", b.dataset.recView === state.recView));
  $("#recVitals").hidden = state.recView !== "vitals";
  $("#recCheckins").hidden = state.recView !== "checkins";
  if (state.recView === "vitals") renderRecVitals(); else renderRecCheckins();
}

// ---------- family (Vitaday progress for now) ----------
function renderFamily() {
  const f = state.family;
  if (!f) {
    $("#familyBox").innerHTML = `<div class="empty"><strong>아직 Family가 없어요.</strong><span>Cho's Vitaday의 내 정보 → Family에서 만들거나 초대 코드로 들어가면, 가족의 오늘 현황이 여기에 보여요.</span></div>`;
    return;
  }
  const me = state.user.uid;
  const today = epochDay();
  const rows = (f.members || []).map((uid) => {
    const st = state.famStatus[uid];
    const name = (f.names && f.names[uid]) || (uid === me ? "나" : "가족");
    const es = st && st.day === today ? st.entries || [] : [];
    const done = es.filter((e) => e.s === "TAKEN").length;
    return `<div class="h-card"><div class="h-card-head"><strong>${esc(name)}${uid === me ? " (나)" : ""}</strong><span class="chip${es.length && done === es.length ? " taken" : ""}">${es.length ? `영양제 ${done}/${es.length}` : "오늘 기록 없음"}</span></div>
      ${es.length ? `<div class="bar"><span style="width:${Math.round((done / es.length) * 100)}%"></span></div>` : ""}</div>`;
  }).join("");
  $("#familyBox").innerHTML = `<p class="hint">${esc(f.name || "Family")} · ${(f.members || []).length}명</p>${rows}
    <p class="fine">컨디션·체크인 공유는 곧 추가돼요. 공유는 각자 켠 항목만 보이게 할 거예요.</p>`;
}

// ---------- me ----------
function renderMe() {
  const nick = state.settings && state.settings.nickname;
  $("#meName").textContent = nick || state.user.displayName || "나";
  $("#meEmail").textContent = state.user.email || "";
}

function renderAll() {
  if (!state.user) return;
  const d = new Date();
  $("#todayLabel").textContent = `${d.getMonth() + 1}월 ${d.getDate()}일 ${"일월화수목금토"[d.getDay()]}요일`;
  if (state.tab === "today") {
    // Don't rebuild the card under the keyboard while the memo is being typed.
    if (!document.activeElement || document.activeElement.id !== "ciNote") renderCheckin();
    renderTodaySupp(); renderTodayVitals();
  }
  else if (state.tab === "records") renderRecords();
  else if (state.tab === "supps") renderSupps();
  else if (state.tab === "family") renderFamily();
  else if (state.tab === "me") renderMe();
}

// ---------- data ----------
function subscribe(uid) {
  const today = epochDay();
  const sub = (ref, fn) => unsubs.push(onSnapshot(ref, fn, (e) => console.warn(e)));
  sub(query(collection(db, "users", uid, "checkins"), where("day", ">=", today - 400)), (s) => {
    const m = {};
    s.docs.forEach((d) => { const v = d.data(); m[v.day] = v; });
    state.checkins = m;
    if (!editing) checkinDraft = null;
    state.checkinsLoaded = true;
    renderAll();
  });
  sub(query(collection(db, "users", uid, "vitals"), where("at", ">=", Date.now() - 400 * 86400000), orderBy("at")), (s) => {
    state.vitals = s.docs.map((d) => ({ id: d.id, ...d.data() }));
    state.vitalsLoaded = true;
    renderAll();
  });
  sub(collection(db, "products"), (s) => { state.products = s.docs.map((d) => ({ id: d.id, ...d.data() })); renderAll(); });
  sub(collection(db, "users", uid, "items"), (s) => { state.items = s.docs.map((d) => ({ id: d.id, ...d.data() })); renderAll(); });
  sub(doc(db, "users", uid, "meta", "cycle"), (s) => { state.cycle = s.exists() ? s.data() : null; renderAll(); });
  sub(doc(db, "users", uid, "meta", "settings"), (s) => { state.settings = s.exists() ? s.data() : null; renderAll(); });
  sub(doc(db, "config", "rotation"), (s) => { state.plan = s.exists() && validPlan(s.data()) ? s.data() : null; });
  sub(query(collection(db, "users", uid, "logs"), where("day", ">=", today - 1)), (s) => {
    const logs = {};
    s.docs.forEach((d) => { const v = d.data(); logs[v.day + "_" + v.key] = v.status; });
    state.logs = logs;
    renderAll();
  });
  unsubs.push(onSnapshot(query(collection(db, "families"), where("members", "array-contains", uid)), { includeMetadataChanges: true }, (s) => {
    if (s.metadata.hasPendingWrites) return;
    const d = s.docs[0];
    const fam = d ? { id: d.id, ...d.data() } : null;
    const changed = (state.family && state.family.id) !== (fam && fam.id);
    state.family = fam;
    if (changed) {
      famUnsubs.forEach((u) => u()); famUnsubs = []; state.famStatus = {};
      if (fam) famUnsubs.push(onSnapshot(collection(db, "families", fam.id, "status"), (ss) => {
        const m = {}; ss.docs.forEach((x) => { m[x.id] = x.data(); }); state.famStatus = m; renderAll();
      }, (e) => console.warn(e)));
    }
    renderAll();
  }, (e) => console.warn(e)));
}
function unsubscribeAll() {
  unsubs.forEach((u) => u()); unsubs = [];
  famUnsubs.forEach((u) => u()); famUnsubs = [];
}

// ---------- events ----------
function wire() {
  $("#googleLogin").addEventListener("click", async () => {
    try { await signInWithGoogle(); } catch (e) {
      if (e && e.code === "auth/popup-closed-by-user") return;
      if (e && e.code === "auth/unauthorized-domain") toast("이 주소는 로그인 허용 목록에 아직 없어요.");
      else fail(e);
    }
  });
  document.querySelectorAll("[data-test-user]").forEach((b) => b.addEventListener("click", () => {
    const [sub, email, name] = b.dataset.testUser.split("|");
    signInTestUser(sub, email, name).catch(fail);
  }));
  document.querySelectorAll(".tab-btn").forEach((b) => b.addEventListener("click", () => switchTab(b.dataset.tab)));
  $("#logout").addEventListener("click", () => { unsubscribeAll(); logOut(); });
  window.addEventListener("popstate", (e) => {
    if (skipPop > 0) { skipPop--; return; }
    if (!state.user) return;
    if (!$("#scrim").hidden) { closeSheet(); return; }
    const st = e.state || {};
    if (st.sheet) { history.back(); return; }
    switchTab(st.tab || "today", { fromHistory: true });
  });
  document.addEventListener("click", (e) => {
    const t = e.target.closest("button, [data-go]");
    if (!t) return;
    if (t.matches("[data-close-sheet]")) { closeSheet(); return; }
    if (t.closest("#checkinCard") && handleCheckinClick(t)) return;
    if (t.dataset.go) switchTab(t.dataset.go);
    else if (t.dataset.dose) setDose(t.dataset.dose, t.dataset.take === "1");
    else if (t.dataset.vitalAdd) openVitalSheet(t.dataset.vitalAdd);
    else if (t.dataset.vitalOpen) { state.recView = "vitals"; switchTab("records"); setTimeout(() => { const el = $("#vital-" + t.dataset.vitalOpen); if (el) el.scrollIntoView({ block: "start" }); }, 30); }
    else if (t.dataset.vitalType) openVitalSheet(t.dataset.vitalType);
    else if (t.dataset.vitalDel) {
      if (confirm("이 기록을 삭제할까요?")) deleteDoc(doc(db, "users", state.user.uid, "vitals", t.dataset.vitalDel)).catch(fail);
    } else if (t.dataset.recView) { state.recView = t.dataset.recView; renderRecords(); }
    else if (t.dataset.cal) { state.calMonth = Math.min(0, state.calMonth + parseInt(t.dataset.cal, 10)); renderRecCheckins(); }
    else if (t.dataset.calDay) { state.calDay = parseInt(t.dataset.calDay, 10); renderRecCheckins(); }
  });
  document.addEventListener("input", (e) => {
    if (e.target.id === "ciNote") { draft().note = e.target.value; saveCheckinSoon(); }
  });
  document.addEventListener("submit", (e) => {
    if (e.target.id === "vitalForm") { e.preventDefault(); saveVital(e.target); }
  });
  $("#scrim").addEventListener("click", (e) => { if (e.target.id === "scrim") closeSheet(); });
}

function start() {
  if (!isConfigured) { showScreen("screenSetup"); return; }
  ({ db } = initFirebase());
  wire();
  if ("serviceWorker" in navigator && !useEmulator) navigator.serviceWorker.register("sw.js").catch(() => {});
  watchAuth((user) => {
    unsubscribeAll();
    state.user = user;
    if (!user) {
      const ua = navigator.userAgent || "";
      $("#inAppWarning").hidden = !/KAKAOTALK|NAVER\(inapp|Instagram|FBAN|FBAV|Line\//i.test(ua);
      $("#emulatorLogin").hidden = !useEmulator;
      showScreen("screenLogin");
      return;
    }
    showScreen("screenApp");
    subscribe(user.uid);
    let tab = "today";
    try { tab = localStorage.getItem("hTab") || "today"; } catch {}
    switchTab(tab);
  });
}
start();

import { initializeApp } from "firebase/app";
import {
  getAuth, connectAuthEmulator, GoogleAuthProvider, signInWithPopup, signInWithRedirect,
  signInWithCredential, onAuthStateChanged, signOut
} from "firebase/auth";
import {
  initializeFirestore, connectFirestoreEmulator, persistentLocalCache, persistentMultipleTabManager, memoryLocalCache
} from "firebase/firestore";
import { firebaseConfig } from "./config.js";

const params = new URLSearchParams(location.search);
const isLocalHost = ["localhost", "127.0.0.1"].includes(location.hostname);
export const useEmulator = isLocalHost && (params.has("emulator") || firebaseConfig.projectId === "REPLACE_ME");
export const isConfigured = useEmulator || firebaseConfig.projectId !== "REPLACE_ME";

let app, auth, db;

// iPhone Safari and home-screen apps block the sign-in window from talking to another
// domain (project.firebaseapp.com). Signing in through the app's own address avoids that;
// it needs https://<site>/__/auth/handler on the Google OAuth client's redirect URI list.
const OWN_AUTH_DOMAINS = ["vitaday.web.app", "vitaday-health.web.app"];
const USE_OWN_AUTH_DOMAIN = true;
const isIos = /iPhone|iPad|iPod/i.test(navigator.userAgent || "") || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const isStandalone = () => navigator.standalone === true || (window.matchMedia && matchMedia("(display-mode: standalone)").matches);

export function initFirebase() {
  if (!isConfigured) return null;
  const config = useEmulator
    ? { apiKey: "demo-key", authDomain: "localhost", projectId: "demo-supplement", appId: "demo" }
    : { ...firebaseConfig, ...(USE_OWN_AUTH_DOMAIN && OWN_AUTH_DOMAINS.includes(location.hostname) ? { authDomain: location.hostname } : {}) };
  app = initializeApp(config);
  auth = getAuth(app);
  auth.languageCode = "ko";
  let localCache;
  try {
    localCache = persistentLocalCache({ tabManager: persistentMultipleTabManager() });
  } catch {
    localCache = memoryLocalCache();
  }
  db = initializeFirestore(app, { localCache });
  if (useEmulator) {
    connectAuthEmulator(auth, "http://127.0.0.1:9099", { disableWarnings: true });
    connectFirestoreEmulator(db, "127.0.0.1", 8080);
  }
  return { app, auth, db };
}

export function watchAuth(cb) {
  return onAuthStateChanged(auth, cb);
}

export async function signInWithGoogle() {
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: "select_account" });
  // A home-screen app on iPhone can't get a popup's answer back: go through a full-page redirect.
  if (USE_OWN_AUTH_DOMAIN && isIos && isStandalone()) { await signInWithRedirect(auth, provider); return; }
  try {
    await signInWithPopup(auth, provider);
  } catch (e) {
    if (e && (e.code === "auth/popup-blocked" || e.code === "auth/operation-not-supported-in-this-environment"
      || (USE_OWN_AUTH_DOMAIN && e.code === "auth/network-request-failed" && isIos))) {
      await signInWithRedirect(auth, provider);
      return;
    }
    throw e;
  }
}

// Emulator only: the auth emulator accepts an unsigned fake Google token, so local
// tests can sign in as distinct users without the Google account picker.
export async function signInTestUser(sub, email, name) {
  if (!useEmulator) throw new Error("emulator only");
  const token = JSON.stringify({ sub, email, email_verified: true, name });
  await signInWithCredential(auth, GoogleAuthProvider.credential(token));
}

export function logOut() {
  return signOut(auth);
}

// Server functions (관리자 통계). Loaded only when an admin opens that view.
export async function callFunction(name, data = {}) {
  const { getFunctions, httpsCallable, connectFunctionsEmulator } = await import("firebase/functions");
  const fns = getFunctions(app, "asia-northeast3");
  if (useEmulator && !callFunction.wired) { connectFunctionsEmulator(fns, "127.0.0.1", 5001); callFunction.wired = true; }
  const res = await httpsCallable(fns, name)(data);
  return res.data;
}

export { auth, db };

// ===== クラウド同期（Firebase Firestore + Googleログイン） =====
//
// LIFT LOG と同じ Firebase プロジェクトを使う。同じ Google アカウントでログインすれば、
// どの端末・ブラウザでも同じ記録が出る。保存先は LIFT LOG とは別の場所なので混ざらない。
//
// 設計の方針（LIFT LOG と同じ）:
//   - localStorage が主。クラウドは「もう一つの置き場所」として扱う
//   - 通信やSDKの読み込みに失敗しても、アプリ本体はそのまま動く
//
// MEAL LOG 固有の点:
//   - 記録は「1日＝1ドキュメント」（users/{uid}/mealDays/{YYYY-MM-DD}）。食事は1日に何件も増えるので、
//     1件ずつにすると同期のたびの読み取りが多くなりすぎる（無料枠は1日5万回）
//   - 毎回すべてを読み直さず、前回の同期のあとにクラウドで変わった日だけを読む（syncedAt で絞る）
//   - 同じ日を2つの端末で変えたときは、あとから変えた方が勝つ（日単位の上書き）
//   - 空にした日も [] のまま送る。これが「この日は消した」の印になる
//   - 目標・からだの値・マイ食品・セット・体重は users/{uid}/mealSettings/main の1つにまとめる
//
// Firebase の設定値（LIFT LOG と同じ）。公開されても問題ない値で、
// 安全性は Firestore のセキュリティルール（ログインした本人だけが自分の users/{uid}/ 以下を読み書きできる）で担保する。
const firebaseConfig = {
  apiKey: "AIzaSyDbdsmtBfoPnM5PxbMDMA91KzUPUUVpyhs",
  authDomain: "workout-app-27d33.firebaseapp.com",
  projectId: "workout-app-27d33",
  storageBucket: "workout-app-27d33.firebasestorage.app",
  messagingSenderId: "855945464580",
  appId: "1:855945464580:web:4d71627edc88e10fcbde51"
};

const SDK = "https://www.gstatic.com/firebasejs/12.18.0/";
const SYNC_KEY = "meal-log-sync-v1";   // { [uid]: { lastPull: ms } } アカウントごとの「どこまで読んだか」
// 他の端末の書き込みが届くまでの時間差を見込んで、少し前から読み直す（重なって読んでも結果は同じ）
const PULL_MARGIN = 60 * 1000;

const card       = document.getElementById("cloudCard");
const statusEl   = document.getElementById("cloudStatus");
const noteEl     = document.getElementById("cloudNote");
const signInBtn  = document.getElementById("cloudSignIn");
const signOutBtn = document.getElementById("cloudSignOut");
const syncBtn    = document.getElementById("cloudSyncNow");
const emailEl    = document.getElementById("cloudEmail");   // どのアカウントの記録と同期しているか（同期の時刻とは別にいつも見せる）
const status = text => { statusEl.textContent = text; };
const note   = text => { noteEl.textContent = text; };

let A, F, auth, db;
let currentUid = null;
let syncing = false, queued = false, timer = null;

// SDKの読み込み。オフラインならここで失敗するが、アプリ本体には影響させない。
try {
  const [appMod, authMod, fsMod] = await Promise.all([
    import(SDK + "firebase-app.js"),
    import(SDK + "firebase-auth.js"),
    import(SDK + "firebase-firestore.js")
  ]);
  A = authMod;
  F = fsMod;
  const app = appMod.initializeApp(firebaseConfig);
  auth = A.getAuth(app);
  db = F.getFirestore(app);
  card.hidden = false;
  start();
} catch (e) {
  console.log("クラウド同期は利用できません（オフラインなど）:", e);
}

function start() {
  signInBtn.onclick = async () => {
    const provider = new A.GoogleAuthProvider();
    // 前に使ったアカウントへ自動でログインせず、毎回アカウントを選ぶ画面を出す（別のアカウントに切り替えられるように）
    provider.setCustomParameters({ prompt: "select_account" });
    try {
      await A.signInWithPopup(auth, provider);
    } catch (e) {
      // ホーム画面に追加したアプリではポップアップが開けないことがあるので、画面遷移方式に切り替える
      if (String(e.code || "").includes("popup")) {
        await A.signInWithRedirect(auth, provider);
        return;
      }
      note("ログインできませんでした：" + (e.code || e.message));
    }
  };
  signOutBtn.onclick = () => A.signOut(auth);
  syncBtn.onclick = () => { liftAt = 0; syncNow(); };

  A.getRedirectResult(auth).catch(() => {});

  A.onAuthStateChanged(auth, user => {
    currentUid = user ? user.uid : null;
    signInBtn.hidden  = !!user;
    signOutBtn.hidden = !user;
    syncBtn.hidden    = !user;
    emailEl.hidden    = !(user && user.email);
    emailEl.textContent = user && user.email ? user.email + " でログイン中" : "";

    if (user) {
      window.mealAIAuth = () => user.getIdToken();
      status("ログイン中");
      note("記録や目標を変えるたびに、自動でクラウドへ反映されます。アプリを開き直したときに、ほかの端末の記録も取り込みます。");
      // 本体の save() から呼ばれる。目標の数字を打つたびに呼ばれるので、少し待ってまとめて送る
      window.cloudSync = () => { clearTimeout(timer); timer = setTimeout(syncNow, 1200); };
      syncNow();
    } else {
      status("未ログイン");
      note("Googleでログインすると、どの端末・ブラウザからでも同じ記録を見られます（LIFT LOG と同じアカウントでOK）。ログアウトしても、この端末の記録は消えません。");
      delete window.cloudSync;
      delete window.mealAIAuth;
    }
  });
}

async function syncNow() {
  if (!currentUid) return;
  if (syncing) { queued = true; return; }   // 同期中に呼ばれたら、終わってから一度だけやり直す
  syncing = true;
  clearTimeout(timer);
  try {
    status("同期中…");
    let changed = await syncDays();
    // LIFT LOG の分は読めなくても食事の同期は止めない。取り込んだ体重を同じ回で送れるよう、設定より先に行う
    let lift;
    try { lift = await syncLift(); } catch (e) { console.warn("LIFT LOG 連携", e); }
    if (await syncSettings(lift?.weights) || lift?.changed) changed = true;
    // 体重を設定に保存できなかったときは、次の同期で読み直せるようにする
    if (lift) liftAt = Date.now();
    window.mealApp.persist();
    if (changed) window.mealApp.render();
    const now = new Date().toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });
    status(`✓ ${now} 同期`);
  } catch (e) {
    // 送れなかった分は印（dirtyDays / settingsDirty）が残っているので、次の同期で送られる
    status("同期エラー");
    note("同期できませんでした：" + (e.code || e.message));
    console.error(e);
  } finally {
    syncing = false;
    if (queued) { queued = false; syncNow(); }
  }
}

function loadSyncInfo() {
  try { return JSON.parse(localStorage.getItem(SYNC_KEY)) || {}; } catch (e) { return {}; }
}

// 日ごとの記録。先にクラウドの変更を取り込み、そのあと端末で変えた日を送る
async function syncDays() {
  const uid = currentUid;
  const s = window.mealApp.getState();
  const info = loadSyncInfo();
  const first = !info[uid];                 // この端末でこのアカウントの同期が初めてか
  const lastPull = first ? 0 : info[uid].lastPull;
  const col = F.collection(db, "users", uid, "mealDays");

  // クラウド → 端末：前回のあとに変わった日だけを読む（初めてなら全部）
  const snap = await F.getDocs(first ? col : F.query(col, F.where("syncedAt", ">", F.Timestamp.fromMillis(lastPull - PULL_MARGIN))));
  let changed = false, newest = lastPull;
  const seen = new Set();
  snap.forEach(d => {
    const r = d.data(), day = d.id;
    seen.add(day);
    if (r.syncedAt) newest = Math.max(newest, r.syncedAt.toMillis());
    if ((r.updatedAt || 0) > (s.dayAt[day] || 0)) {
      s.days[day] = r.entries || [];
      s.dayAt[day] = r.updatedAt;
      s.dirtyDays = s.dirtyDays.filter(x => x !== day);   // クラウドの方が新しいので、端末の分は送らない
      changed = true;
    }
  });

  // 初めての同期では、この端末にだけある日（ログイン前に付けた記録）も送る
  if (first) {
    for (const day of Object.keys(s.days)) {
      if (!seen.has(day) && !s.dirtyDays.includes(day)) {
        if (!s.dayAt[day]) s.dayAt[day] = Date.now();
        s.dirtyDays.push(day);
      }
    }
  }

  // 端末 → クラウド：変えた日を送る。Firestore の1回の書き込みは500件までなので分ける
  const sent = new Map();   // 送った日 → 送ったときの updatedAt
  const dirty = [...s.dirtyDays];
  for (let i = 0; i < dirty.length; i += 400) {
    const batch = F.writeBatch(db);
    for (const day of dirty.slice(i, i + 400)) {
      const at = s.dayAt[day] || Date.now();
      s.dayAt[day] = at;
      sent.set(day, at);
      batch.set(F.doc(col, day), { entries: s.days[day] || [], updatedAt: at, syncedAt: F.serverTimestamp() });
    }
    await batch.commit();
  }
  // 送っている間にまた変えた日は、印を残して次の同期で送り直す
  s.dirtyDays = s.dirtyDays.filter(day => sent.get(day) !== s.dayAt[day]);

  info[uid] = { lastPull: newest };
  localStorage.setItem(SYNC_KEY, JSON.stringify(info));
  return changed;
}

// 目標・からだの値（profile / mode / manual）は、あとから変えた方が勝つ。
// マイ食品・セットは1件ずつ、体重は1日ずつ、両方の端末の分を合わせる（片方で入れたものが消えないように）。
// 2つの端末が同時に書いても混ざらないよう、読んで合わせて書くまでをトランザクションで行う
async function syncSettings(liftWeights) {
  const s = window.mealApp.getState();
  const ref = F.doc(db, "users", currentUid, "mealSettings", "main");
  const merged = await F.runTransaction(db, async tx => {
    const snap = await tx.get(ref);
    const r = snap.exists() ? snap.data() : null;
    const m = mergeSettings(s, r, liftWeights);
    if (!r || JSON.stringify(pick(m)) !== JSON.stringify(pick(r))) tx.set(ref, m);
    return m;
  });
  // 送っている間に端末でまた変えた分は、もう一度合わせて残す（印も残して次の同期で送る）
  const before = JSON.stringify(pick(fromState(s)));
  const now = mergeSettings(s, merged, liftWeights);
  s.profile = { ...s.profile, ...now.profile };
  s.mode = now.mode;
  s.manual = now.manual;
  s.myFoods = now.myFoods;
  s.sets = now.sets;
  s.weights = now.weights;
  s.weightAt = now.weightAt;
  s.deleted = now.deleted;
  s.settingsAt = now.updatedAt;
  s.settingsDirty = JSON.stringify(pick(now)) !== JSON.stringify(pick(merged));
  return JSON.stringify(pick(now)) !== before;
}

// LIFT LOG（同じ Firebase プロジェクト）との連携。
// ・トレーニングした日：users/{uid}/logs の date を直近60日分だけ読む
// ・体重：users/{uid}/bodyweight/{日付} = { kg, at（ISO 文字列）}。日ごとに新しい方を両方に残す。
//   MEAL LOG で消した日は LIFT LOG 側に「消した」を表せないので送らない（weightAt が新しいので読み戻しもしない）
// 読み取りが増えすぎないよう、数分おきにだけ行う
let liftAt = 0;
const LIFT_EVERY = 3 * 60 * 1000;
async function syncLift() {
  if (Date.now() - liftAt < LIFT_EVERY) return;
  const uid = currentUid, app = window.mealApp, s = app.getState();
  const since = app.addDays(app.ymd(new Date()), -60);
  const logs = await F.getDocs(F.query(F.collection(db, "users", uid, "logs"), F.where("date", ">=", since)));
  const days = [];
  logs.forEach(d => { const r = d.data(); if (r.date && !r.deleted) days.push(r.date); });
  const changed = app.setTrainDays(days);

  const col = F.collection(db, "users", uid, "bodyweight");
  const snap = await F.getDocs(col);
  const remote = new Map();
  snap.forEach(d => remote.set(d.id, d.data()));
  const weights = new Map();
  remote.forEach((r, day) => {
    const kg = Number(r.kg), at = Date.parse(r.at || "") || 0;
    if (kg > 0 && at > (s.weightAt[day] || 0)) weights.set(day, { kg, at });
  });
  const batch = F.writeBatch(db);
  let writes = 0;
  for (const [day, kg] of Object.entries(s.weights)) {
    if (kg == null || !/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    const at = s.weightAt[day] || 0, r = remote.get(day);
    if (!r || at > (Date.parse(r.at || "") || 0)) {
      batch.set(F.doc(col, day), { kg, at: new Date(at || Date.now()).toISOString() });
      writes++;
    }
  }
  if (writes) await batch.commit();
  return { changed, weights };
}

// 端末の状態を、クラウドの文書と同じ形にする
function fromState(s) {
  return { profile: s.profile, mode: s.mode, manual: s.manual, myFoods: s.myFoods, sets: s.sets,
           weights: s.weights, weightAt: s.weightAt, deleted: s.deleted, updatedAt: s.settingsAt };
}
// 比べるときの順番をそろえる（キーの並びが違うだけで「変わった」としないため）
function pick(d) {
  const sortKeys = o => Object.fromEntries(Object.keys(o || {}).sort().map(k => [k, o[k]]));
  return [sortKeys(d.profile), d.mode || "auto", d.manual || null, d.myFoods || [], d.sets || [],
          sortKeys(d.weights), sortKeys(d.weightAt), sortKeys(d.deleted), d.updatedAt || 0];
}

export function mergeSettings(s, r, liftWeights) {
  const local = fromState(s);
  if (!r && !liftWeights?.size) return local;
  r = r || {};
  // 目標・からだは丸ごと新しい方
  const core = (r.updatedAt || 0) > (s.settingsAt || 0) ? r : local;
  // 消した印は新しい時刻を残す
  const deleted = { ...(r.deleted || {}) };
  for (const [id, at] of Object.entries(local.deleted || {})) deleted[id] = Math.max(deleted[id] || 0, at);
  // マイ食品・セット：同じ id なら新しい方。消した印より前のものは消す。新しい順に並べる
  const mergeList = (a, b) => {
    const m = new Map();
    for (const x of [...(a || []), ...(b || [])]) {
      const y = m.get(x.id);
      if (!y || (x.at || 0) > (y.at || 0)) m.set(x.id, x);
    }
    return [...m.values()].filter(x => !((deleted[x.id] || 0) >= (x.at || 0) && deleted[x.id]))
      .sort((x, y) => (y.at || 0) - (x.at || 0));
  };
  // 体重：日ごとに新しい方（null は「消した」）
  const weights = {}, weightAt = {};
  for (const d of new Set([...Object.keys(local.weights || {}), ...Object.keys(r.weights || {})])) {
    const la = (local.weightAt || {})[d] || 0, ra = (r.weightAt || {})[d] || 0;
    const useLocal = d in (local.weights || {}) && (la > ra || (la === ra && !(d in (r.weights || {}))) || (la === ra && local.weights[d] != null));
    weights[d] = useLocal ? local.weights[d] : r.weights[d];
    weightAt[d] = Math.max(la, ra);
  }
  for (const [day, { kg, at }] of liftWeights || []) {
    if (at <= (weightAt[day] || 0)) continue;
    weights[day] = kg;
    weightAt[day] = at;
  }

  // 採用した目標を保存した端末が、まだ知らない最新の体重だけを反映する。
  // 体重の取り込みで目標の更新時刻は進めない。
  const profile = { ...(core.profile || {}) };
  const last = Object.keys(weights).filter(day => weights[day] != null).sort().pop();
  if (last && weightAt[last] > (core.weightAt?.[last] || 0)) profile.weight = weights[last];
  return {
    profile, mode: core.mode === "manual" ? "manual" : "auto", manual: core.manual || null,
    myFoods: mergeList(local.myFoods, r.myFoods), sets: mergeList(local.sets, r.sets),
    weights, weightAt, deleted,
    updatedAt: Math.max(r.updatedAt || 0, s.settingsAt || 0),
  };
}

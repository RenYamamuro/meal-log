import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("../firebase-sync.js", import.meta.url), "utf8");
// ブラウザと SDK の初期化を省き、同期の入口から実際の同期コードを動かす。
const syncCode = source.slice(source.indexOf("async function syncNow()"))
  .replace("export function mergeSettings", "function mergeSettings");
const createSync = new Function("F", "window", "localStorage", "status", "note", "console", `
  const db = {}, currentUid = "test-user", SYNC_KEY = "sync", PULL_MARGIN = 60 * 1000;
  let syncing = false, queued = false, timer = null;
  ${syncCode}
  return syncNow;
`);

function setup() {
  const day = "2026-12-15";
  const weightAt = Date.parse("2026-12-15T00:00:00Z");
  const state = {
    profile: { weight: 60, goal: "keep", height: 170 },
    mode: "auto", manual: null, settingsAt: weightAt - 1,
    days: {}, dayAt: {}, dirtyDays: [], weights: {}, weightAt: {},
    myFoods: [], sets: [], deleted: {},
  };
  const newGoal = {
    profile: { weight: 60, goal: "cut", height: 172 },
    mode: "manual", manual: { k: 1800, p: 110, f: 50, c: 227 },
    updatedAt: weightAt + 1,
    weights: {}, weightAt: {}, myFoods: [], sets: [], deleted: {},
  };
  let cloud = structuredClone(newGoal);
  const errors = [];
  const F = {
    collection: (_db, ...path) => path.join("/"),
    doc: () => "mealSettings/main",
    query: collection => collection,
    where: () => {},
    getDocs: async collection => collection.endsWith("/bodyweight")
      ? [{ id: day, data: () => ({ kg: 62.5, at: new Date(weightAt).toISOString() }) }]
      : [],
    writeBatch: () => ({ set() {}, commit: async () => {} }),
    runTransaction: async (_db, update) => update({
      get: async () => ({ exists: () => Boolean(cloud), data: () => structuredClone(cloud) }),
      set: (_ref, data) => { cloud = structuredClone(data); },
    }),
  };
  const window = { mealApp: {
    getState: () => state,
    addDays: value => value, ymd: () => day, setTrainDays: () => false,
    persist() {}, render() {},
  } };
  const storage = { getItem: () => null, setItem() {} };
  const sync = createSync(F, window, storage, () => {}, () => {}, {
    error: error => errors.push(error), warn: (_label, error) => errors.push(error),
  });
  return { day, weightAt, state, newGoal, getCloud: () => cloud,
    setCloud: data => { cloud = data; }, F, errors, sync };
}

function assertSynced({ day, weightAt, state, newGoal, getCloud }, kg, at = weightAt) {
  for (const data of [state, getCloud()]) {
    assert.deepEqual(data.profile, { ...newGoal.profile, weight: kg });
    assert.equal(data.mode, newGoal.mode);
    assert.deepEqual(data.manual, newGoal.manual);
    assert.equal(data.weights[day], kg);
    assert.equal(data.weightAt[day], at);
    assert.equal(data.updatedAt ?? data.settingsAt, newGoal.updatedAt);
  }
}

test("LIFT LOG の新しい体重と別端末で更新した目標を、端末とクラウドの両方に残す", async () => {
  const fixture = setup();
  await fixture.sync();
  assert.deepEqual(fixture.errors, []);
  assertSynced(fixture, 62.5);
  await fixture.sync();
  assert.deepEqual(fixture.errors, []);
  assertSynced(fixture, 62.5);
});

test("別端末が LIFT LOG を再取得せず同期しても、取り込んだ体重が残る", async () => {
  const fixture = setup();
  await fixture.sync();
  const second = setup();
  second.F.getDocs = async () => [];
  second.setCloud(fixture.getCloud());
  const { profile, mode, manual, updatedAt } = second.newGoal;
  Object.assign(second.state, { profile: { ...profile }, mode, manual, settingsAt: updatedAt });
  await second.sync();
  assert.deepEqual(second.errors, []);
  assertSynced(second, 62.5);
});

test("同じ日に MEAL LOG 側でより新しく記録した体重を残す", async () => {
  const fixture = setup();
  const { day, weightAt, newGoal } = fixture;
  fixture.setCloud({ ...newGoal, profile: { ...newGoal.profile, weight: 64 },
    weights: { [day]: 64 }, weightAt: { [day]: weightAt + 2 } });
  await fixture.sync();
  assert.deepEqual(fixture.errors, []);
  assertSynced(fixture, 64, weightAt + 2);
});

test("設定同期が失敗しても、次の同期で体重と目標を合わせる", async () => {
  const fixture = setup();
  const runTransaction = fixture.F.runTransaction;
  const failure = new Error("設定の同期に失敗");
  fixture.F.runTransaction = async () => { throw failure; };
  await fixture.sync();
  assert.deepEqual(fixture.errors, [failure]);
  fixture.F.runTransaction = runTransaction;
  await fixture.sync();
  assert.deepEqual(fixture.errors, [failure]);
  assertSynced(fixture, 62.5);
});

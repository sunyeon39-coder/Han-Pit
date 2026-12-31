/**
 * 테스트용 메모리 Firestore — functions/index.js 가 쓰는 만큼만 흉내 낸다.
 * (doc / collection.where / collectionGroup.where.limit / runTransaction get·set(merge) / FieldValue.delete·increment)
 * installFakeAdmin() 을 index.js 를 require 하기 전에 불러야 firebase-admin 대신 이것이 쓰인다.
 */
const path = require("node:path");

const DELETE = Symbol("FieldValue.delete");
class Increment {
  constructor(n) {
    this.n = n;
  }
}
const FieldValue = {delete: () => DELETE, serverTimestamp: () => Date.now(), increment: (n) => new Increment(n)};

const isPlainObject = (v) => v && typeof v === "object" && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const clone = (v) => (v === undefined ? undefined : structuredClone(v));

function applyWrite(prev, data, merge) {
  if (!merge) {
    const out = {};
    for (const [k, v] of Object.entries(data)) if (v !== DELETE) out[k] = v instanceof Increment ? v.n : clone(v);
    return out;
  }
  const out = clone(prev) || {};
  for (const [k, v] of Object.entries(data)) {
    if (v === DELETE) delete out[k];
    else if (v instanceof Increment) out[k] = (Number(out[k]) || 0) + v.n;
    else if (isPlainObject(v) && isPlainObject(out[k])) out[k] = applyWrite(out[k], v, true);
    else out[k] = clone(v);
  }
  return out;
}

class FakeDb {
  constructor() {
    this.docs = new Map(); // path → data
  }

  seed(p, data) {
    this.docs.set(p, clone(data));
  }

  get(p) {
    return clone(this.docs.get(p));
  }

  doc(p) {
    return makeDocRef(this, p);
  }

  collection(p) {
    return makeQuery(this, (docPath) => parentPath(docPath) === p);
  }

  collectionGroup(name) {
    return makeQuery(this, (docPath) => {
      const parts = docPath.split("/");
      return parts.length >= 2 && parts[parts.length - 2] === name;
    });
  }

  batch() {
    const ops = [];
    const b = {
      set: (ref, data, opts = {}) => (ops.push(() => this.docs.set(ref.path, applyWrite(this.docs.get(ref.path), data, !!opts.merge))), b),
      delete: (ref) => (ops.push(() => this.docs.delete(ref.path)), b),
      commit: async () => ops.forEach((op) => op())
    };
    return b;
  }

  async runTransaction(fn) {
    const writes = [];
    const tx = {
      get: async (ref) => snapshot(this, ref.path),
      set: (ref, data, opts = {}) => {
        writes.push({path: ref.path, data, merge: !!opts.merge});
        return tx;
      }
    };
    const result = await fn(tx);
    for (const w of writes) this.docs.set(w.path, applyWrite(this.docs.get(w.path), w.data, w.merge));
    return result;
  }
}

function parentPath(p) {
  return p.split("/").slice(0, -1).join("/");
}

function makeDocRef(db, p) {
  const parts = p.split("/");
  return {
    path: p,
    id: parts[parts.length - 1],
    get parent() {
      const collPath = parentPath(p);
      return {
        path: collPath,
        id: collPath.split("/").pop(),
        parent: collPath.includes("/") ? makeDocRef(db, parentPath(collPath)) : null
      };
    },
    get: async () => snapshot(db, p),
    set: async (data, opts = {}) => {
      db.docs.set(p, applyWrite(db.docs.get(p), data, !!opts.merge));
    }
  };
}

function snapshot(db, p) {
  const exists = db.docs.has(p);
  const ref = makeDocRef(db, p);
  return {
    ref,
    id: ref.id,
    exists,
    data: () => (exists ? clone(db.docs.get(p)) : undefined),
    get: (field) => (exists ? clone(db.docs.get(p)[field]) : undefined)
  };
}

const OPS = {
  "==": (a, b) => a === b,
  "<=": (a, b) => a != null && a <= b,
  "<": (a, b) => a != null && a < b,
  ">=": (a, b) => a != null && a >= b,
  ">": (a, b) => a != null && a > b
};

function makeQuery(db, match, filters = [], max = Infinity) {
  return {
    where: (field, op, value) => makeQuery(db, match, [...filters, {field, op, value}], max),
    limit: (n) => makeQuery(db, match, filters, n),
    get: async () => {
      const docs = [...db.docs.keys()]
        .filter(match)
        .filter((p) => filters.every((f) => OPS[f.op](db.docs.get(p)[f.field], f.value)))
        .slice(0, max)
        .map((p) => snapshot(db, p));
      return {docs, empty: docs.length === 0, size: docs.length};
    }
  };
}

/** firebase-admin 하위 모듈을 require 캐시에 가짜로 꽂는다 */
/** 보낸 FCM 메시지 기록 — 테스트에서 sent 를 확인한다 */
const messaging = {
  sent: [],
  send: async (msg) => {
    messaging.sent.push(msg);
    return "fake";
  },
  sendEach: async () => ({responses: []})
};

function installFakeAdmin(db) {
  const fnDir = path.join(__dirname, "..");
  const put = (name, exportsObj) => {
    const resolved = require.resolve(name, {paths: [fnDir]});
    require.cache[resolved] = {id: resolved, filename: resolved, loaded: true, exports: exportsObj};
  };
  put("firebase-admin/app", {initializeApp: () => ({})});
  put("firebase-admin/firestore", {getFirestore: () => db, FieldValue, FieldPath: {documentId: () => "__name__"}});
  put("firebase-admin/messaging", {getMessaging: () => messaging});
  put("firebase-admin/auth", {getAuth: () => ({getUserByEmail: async () => { throw new Error("no auth in tests"); }})});
}

module.exports = {FakeDb, FieldValue, installFakeAdmin, messaging};

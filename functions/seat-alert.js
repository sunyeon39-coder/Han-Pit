/** 좌석 비상 / Break 표시 → 그 대회 운영자 전원에게 FCM (index.js 에서 분리) */
const {onDocumentWritten} = require("firebase-functions/v2/firestore");
const {FieldValue, FieldPath} = require("firebase-admin/firestore");
const {getAuth} = require("firebase-admin/auth");
const {toMillis, pushLangOf, PUSH_TEXT, resolveTargetUrlForPush, deadTokenWrite} = require("./push-common");

function normAlertKind(data = {}) {
  const k = String(data && data.alertKind || "").trim();
  if (k === "emergency" || k === "break") return k;
  return data && data.alertActive === true ? "emergency" : "";
}

function buildSeatAlertNotifier({db, messaging, SYSTEM_ADMIN_EMAILS}) {
  /* =====================================================================
   * 좌석 상태 표시(비상 / Break) — global_seats.alertKind 가 켜지면
   * 그 대회를 관리하는 admin/운영자 전원에게 백그라운드 FCM 전송.
   * (foreground 깜박임/소리는 클라이언트가 이미 처리 — 여기는 잠금화면·앱 종료 대비)
   * ===================================================================== */
  const SEAT_ALERT_MAX_AGE_MS = 5 * 60 * 1000;

  /**
   * 이 대회를 운영하는 사용자 uid 집합 — 이 대회 직접 허용 운영자 + 시스템 admin.
   * 예전엔 role=="admin" 전체를 넣어, 다른 대회만 맡은 운영자까지 이 대회 비상 알림을 받았다
   * (role 은 어느 대회든 직접 허용이 하나라도 있으면 admin 이 된다).
   */
  let systemAdminUidsCache = null;
  let systemAdminUidsCachedAt = 0;
  async function resolveSystemAdminUids() {
    if (systemAdminUidsCache && Date.now() - systemAdminUidsCachedAt < 10 * 60 * 1000) return systemAdminUidsCache;
    const uids = [];
    for (const email of SYSTEM_ADMIN_EMAILS) {
      try {
        const rec = await getAuth().getUserByEmail(email);
        if (rec && rec.uid && rec.emailVerified !== false) uids.push(rec.uid);
      } catch (e) {
        console.warn("[notifyGlobalSeatAlert] system admin lookup failed", e && e.code);
      }
    }
    systemAdminUidsCache = uids;
    systemAdminUidsCachedAt = Date.now();
    return uids;
  }

  async function collectTournamentAdminUids(tournamentId) {
    const tid = String(tournamentId || "").trim();
    const uids = new Set();
    if (!tid) return uids;
    const queries = [
      db.collection("users").where("opsTournamentIds", "array-contains", tid),
      db.collection("users").where(new FieldPath("allowedEvents", tid), "==", true)
    ];
    // 시스템 admin 은 users 문서의 email 필드(본인이 고칠 수 있음)가 아니라 Firebase Auth 의
    // 실제 로그인 이메일로 찾는다 — 예전엔 아무나 email 필드를 바꿔 모든 대회 알림을 받을 수 있었다.
    for (const uid of await resolveSystemAdminUids()) uids.add(uid);
    const results = await Promise.allSettled(queries.map((q) => q.get()));
    results.forEach((r, i) => {
      if (r.status !== "fulfilled") {
        console.warn("[notifyGlobalSeatAlert] admin query failed", i, r.reason && r.reason.message);
        return;
      }
      r.value.forEach((d) => uids.add(d.id));
    });
    return uids;
  }

  const notifyGlobalSeatAlert = onDocumentWritten(
    {
      document: "tournaments/{tournamentId}/global_seats/{seatDocId}",
      region: "asia-northeast3"
    },
    async (event) => {
      const change = event.data;
      if (!change || !change.after || !change.after.exists) return;

      const after = change.after.data() || {};
      const before = change.before && change.before.exists ? change.before.data() || {} : {};

      const kind = normAlertKind(after);
      if (!kind) return;                       // 꺼짐 / 원래 안 켜짐
      if (kind === normAlertKind(before)) return; // 좌표·타이머 등 무관한 쓰기

      const alertAtMs = toMillis(after.alertAt);
      if (alertAtMs && Date.now() - alertAtMs > SEAT_ALERT_MAX_AGE_MS) return; // 늦은 트리거·재시도

      const pushKey = `${kind}|${alertAtMs}`;
      if (String(after.alertPushKey || "") === pushKey) return;

      // 중복 전송 방지 — 이 pushKey 를 먼저 문서에 claim
      let claimed = false;
      try {
        claimed = await db.runTransaction(async (tx) => {
          const snap = await tx.get(change.after.ref);
          if (!snap.exists) return false;
          const cur = snap.data() || {};
          if (normAlertKind(cur) !== kind) return false;
          if (String(cur.alertPushKey || "") === pushKey) return false;
          tx.set(change.after.ref, {alertPushKey: pushKey}, {merge: true});
          return true;
        });
      } catch (e) {
        console.error("[notifyGlobalSeatAlert] claim tx failed", e);
        return;
      }
      if (!claimed) return;

      const tid = String(event.params.tournamentId || "").trim();
      const byUid = String(after.alertBy || "").trim();

      const adminUids = await collectTournamentAdminUids(tid);
      const targets = [...adminUids].filter((u) => u && u !== byUid);
      if (!targets.length) return;

      const seatLabel = String(after.label || after.no || after.seatId || change.after.id || "").trim();
      const person = String(after.person || "").trim();
      const detail = [seatLabel ? `Seat ${seatLabel}` : "", person && person !== "비어있음" ? person : ""]
        .filter(Boolean)
        .join(" · ");
      const alertText = (lang) => {
        const T = PUSH_TEXT[lang];
        const k = kind === "emergency" ? T.emergency : T.breakKind;
        return {title: `Han Pit · ${k}`, body: T.alertBody(detail || T.seat, k)};
      };
      const targetUrl = resolveTargetUrlForPush(
        `./global-layout.html?tournamentId=${encodeURIComponent(tid)}`
      );
      const notifyTag = `hanpit-seatalert-${tid}-${String(after.seatId || change.after.id || "").trim()}`;

      const userSnaps = await db.getAll(...targets.map((u) => db.doc(`users/${u}`)));
      const sends = [];
      for (const snap of userSnaps) {
        if (!snap.exists) continue;
        const uid = snap.id;
        const token = String(snap.get("fcmToken") || "").trim();
        if (!token) continue;
        const {title, body} = alertText(pushLangOf(snap));

        void db
          .doc(`users/${uid}`)
          .set({appBadgeCount: FieldValue.increment(1)}, {merge: true})
          .catch(() => {});

        sends.push(
          messaging
            .send({
              token,
              data: {
                title,
                body,
                targetUrl,
                appBadgeCount: "1",
                notifyTag,
                uid,
                seatAlert: "1",
                alertKind: kind
              },
              android: {priority: "high"},
              apns: {
                headers: {"apns-priority": "10"},
                payload: {aps: {contentAvailable: true}}
              },
              webpush: {
                fcmOptions: {link: targetUrl},
                headers: {Urgency: "high", TTL: "3600"}
              }
            })
            .catch((err) => {
              const code = String(err && err.code || "");
              void db
                .doc(`users/${uid}`)
                .set({appBadgeCount: FieldValue.increment(-1)}, {merge: true})
                .catch(() => {});
              if (
                code === "messaging/invalid-registration-token" ||
                code === "messaging/registration-token-not-registered"
              ) {
                return db.doc(`users/${uid}`).set(deadTokenWrite(token), {merge: true}).catch(() => {});
              }
              console.error("[notifyGlobalSeatAlert] send failed", uid, code, err && err.message);
            })
        );
      }
      await Promise.allSettled(sends);
      console.info("[notifyGlobalSeatAlert]", tid, kind, "targets", targets.length, "sent", sends.length);
    }
  );

  return {notifyGlobalSeatAlert};
}

module.exports = {buildSeatAlertNotifier, normAlertKind};

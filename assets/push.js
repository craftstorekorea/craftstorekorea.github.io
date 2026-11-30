/* ===== SBPress v10.19 · 브라우저 웹 푸시 (assets/push.js)
   #/desk · 마이페이지에 [🔔 브라우저 알림 켜기/끄기] 카드를 그리고, 알림이 올 때
   열린 탭에서도 Notification 을 띄웁니다.

   · 구독은 navigator.serviceWorker.ready → pushManager.subscribe(VAPID 공개 키)
     → RPC push_subscription_save (본인 행만) 순서로 저장합니다.
   · VAPID 키가 서버에 없으면(함수 configured:false) 구독 버튼 대신 안내만 보여 주고,
     인앱 알림·열린 탭 알림은 그대로 동작합니다.
   · 다른 모듈이 쓰는 창구: window.CRAFT_PUSH.notify(title, body, link) · .drain()
   의존: assets/config.js · assets/auth.js · assets/i18n.js
*/
(function () {
  "use strict";

  var CFG = window.CRAFT_SUPABASE || {};
  var API = String(CFG.url || "").replace(/\/+$/, "");
  var KEY = CFG.anonKey || "";

  function I(k, v) {
    return window.CRAFT_I18N ? window.CRAFT_I18N.t(k, v) : k;
  }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function $(s, r) { return (r || document).querySelector(s); }

  function token() {
    if (window.CRAFT_AUTH && window.CRAFT_AUTH.token) return window.CRAFT_AUTH.token();
    return null;
  }
  function signedIn() {
    return !!(window.CRAFT_AUTH && window.CRAFT_AUTH.isSignedIn && window.CRAFT_AUTH.isSignedIn());
  }

  var P = {
    supported: false, perm: "default", sub: null, status: null, busy: false,
    missing: false, mounted: false, key: ""
  };

  /* ---------------- 유틸 ---------------- */
  function b64ToBytes(s) {
    var pad = "=".repeat((4 - (s.length % 4)) % 4);
    var raw = atob((s + pad).replace(/-/g, "+").replace(/_/g, "/"));
    var out = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }
  function fnUrl() { return API + "/functions/v1/push-send"; }

  function rest(path, method, body, prefer) {
    var t = token();
    var headers = { apikey: KEY, "Content-Type": "application/json", Accept: "application/json" };
    if (t) headers.Authorization = "Bearer " + t;
    if (prefer) headers.Prefer = prefer;
    return fetch(API + "/rest/v1/" + path, {
      method: method || "GET",
      headers: headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store"
    }).then(function (r) {
      return r.text().then(function (txt) {
        var data = null;
        try { data = txt ? JSON.parse(txt) : null; } catch (e) { data = null; }
        if (!r.ok) {
          var err = new Error((data && data.message) || ("HTTP " + r.status));
          err.status = r.status;
          throw err;
        }
        return data;
      });
    });
  }
  function rpc(name, args) {
    return rest("rpc/" + name, "POST", args || {});
  }

  /* ---------------- 상태 ---------------- */
  function detect() {
    P.supported = !!(window.PushManager && navigator.serviceWorker && window.Notification && window.isSecureContext !== false);
    try { P.perm = window.Notification ? window.Notification.permission : "denied"; } catch (e) { P.perm = "denied"; }
  }

  function fetchStatus() {
    if (!API || !KEY) return Promise.resolve(null);
    var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, 4000) : 0;
    return fetch(fnUrl() + "?status=1", {
      headers: { apikey: KEY }, cache: "no-store", signal: ctrl ? ctrl.signal : undefined
    }).then(function (r) {
      if (r.status === 404) { P.missing = true; return null; }
      return r.json();
    }).then(function (d) {
      P.status = d && typeof d === "object" ? d : null;
      P.key = (d && d.publicKey) || "";
      return P.status;
    }).catch(function () { P.status = null; return null; })
      .then(function (d) { if (timer) clearTimeout(timer); return d; });
  }

  function currentSub() {
    if (!P.supported) return Promise.resolve(null);
    /* 서비스 워커가 아직 준비되지 않았거나 등록이 막힌 환경에서 ready 가 끝나지 않을 수 있어
       1.5초까지만 기다립니다(그래도 카드는 그대로 그립니다). */
    var ready = navigator.serviceWorker.ready
      .then(function (reg) { return reg.pushManager.getSubscription(); })
      .catch(function () { return null; });
    var wait = new Promise(function (res) { setTimeout(function () { res(null); }, 1500); });
    return Promise.race([ready, wait]).then(function (s) { P.sub = s || null; return P.sub; });
  }

  /* ---------------- 카드 ---------------- */
  function cardHtml() {
    return '<section class="desk-card push-card" id="push-card" aria-labelledby="push-h">' +
      '<div class="desk-card-head"><h3 id="push-h">🔔 ' + esc(I("push.title")) + '</h3>' +
        '<span class="desk-tag" id="push-state">' + esc(I("push.checking")) + '</span></div>' +
      '<p class="push-note" id="push-note"></p>' +
      '<div class="push-actions">' +
        '<button type="button" class="btn btn-primary btn-sm" id="push-toggle">' + esc(I("push.on")) + '</button>' +
        '<button type="button" class="btn btn-ghost btn-sm" id="push-test">' + esc(I("push.test")) + '</button>' +
      '</div>' +
      '<p class="desk-msg" id="push-msg" role="status" aria-live="polite"></p>' +
    "</section>";
  }

  function mount() {
    if (P.mounted || !signedIn()) return;
    var host = $("#desk-app");
    if (!host || host.hidden) {
      /* 마이페이지 — 알림 수신 설정 카드 뒤에 붙입니다. */
      var mp = $("#mp-notify");
      if (mp && mp.parentNode) {
        if ($("#push-card")) { P.mounted = true; return; }
        mp.insertAdjacentHTML("afterend", cardHtml());
      } else return;
    } else {
      if ($("#push-card")) { P.mounted = true; bind(); return; }
      var week = $("#desk-week-card") || null;
      if (week && week.parentNode) week.insertAdjacentHTML("afterend", cardHtml());
      else host.insertAdjacentHTML("beforeend", cardHtml());
    }
    P.mounted = true;
    bind();
    refresh();
  }

  function bind() {
    var t = $("#push-toggle");
    if (t && !t.getAttribute("data-bound")) {
      t.setAttribute("data-bound", "1");
      t.addEventListener("click", function () { P.sub ? off() : on(); });
    }
    var b = $("#push-test");
    if (b && !b.getAttribute("data-bound")) {
      b.setAttribute("data-bound", "1");
      b.addEventListener("click", function () { test(); });
    }
  }

  function setMsg(text, ok) {
    var el = $("#push-msg");
    if (!el) return;
    el.textContent = text || "";
    el.className = "desk-msg" + (ok ? " ok" : ok === false ? " err" : "");
  }

  function paint() {
    var st = $("#push-state"), note = $("#push-note"), t = $("#push-toggle"), b = $("#push-test");
    if (!st) return;
    var server = P.status;
    var serverOk = !!(server && server.configured);
    var on = !!P.sub;
    if (!P.supported) {
      st.textContent = I("push.state.unsupported");
      if (note) note.textContent = I("push.note.unsupported");
      if (t) t.hidden = true;
      if (b) b.hidden = true;
      return;
    }
    if (P.perm === "denied") {
      st.textContent = I("push.state.denied");
      if (note) note.textContent = I("push.note.denied");
      if (t) { t.hidden = false; t.textContent = I("push.on"); }
      if (b) b.disabled = true;
      return;
    }
    if (on && serverOk) {
      st.textContent = I("push.state.on");
      if (note) note.textContent = I("push.note.on");
    } else if (on && !serverOk) {
      st.textContent = I("push.state.local");
      if (note) note.textContent = I("push.note.local");
    } else if (!serverOk) {
      st.textContent = server && server.ok === false ? I("push.state.error") : I("push.state.noserver");
      if (note) note.textContent = I("push.note.noserver");
    } else {
      st.textContent = I("push.state.off");
      if (note) note.textContent = I("push.note.off");
    }
    if (t) { t.hidden = false; t.textContent = on ? I("push.off") : I("push.on"); }
    if (b) { b.hidden = false; b.disabled = !P.supported; }
  }

  function refresh() {
    detect();
    paint();                                   /* 먼저 현재 상태를 보여 주고 */
    return fetchStatus().then(currentSub).then(function () { paint(); }).catch(function () { paint(); });
  }

  /* ---------------- 켜기 · 끄기 ---------------- */
  function on() {
    if (P.busy) return;
    P.busy = true;
    setMsg(I("push.asking"));
    var ask = (P.perm === "granted") ? Promise.resolve("granted") : window.Notification.requestPermission();
    ask.then(function (perm) {
      P.perm = perm;
      if (perm !== "granted") {
        P.busy = false;
        paint();
        setMsg(perm === "denied" ? I("push.note.denied") : I("push.canceled"), false);
        return;
      }
      if (!P.key) {
        /* 서버 키가 없으면 열린 탭 알림만 켭니다. */
        P.busy = false;
        paint();
        setMsg(I("push.note.localOnly"), true);
        localTest();
        return;
      }
      return navigator.serviceWorker.ready.then(function (reg) {
        return reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: b64ToBytes(P.key)
        });
      }).then(function (sub) {
        P.sub = sub;
        var j = sub.toJSON();
        return rpc("push_subscription_save", {
          p_endpoint: j.endpoint,
          p_p256dh: (j.keys && j.keys.p256dh) || "",
          p_auth: (j.keys && j.keys.auth) || "",
          p_ua: String(navigator.userAgent || "").slice(0, 300)
        });
      }).then(function () {
        P.busy = false;
        paint();
        setMsg(I("push.saved"), true);
      }).catch(function (e) {
        P.busy = false;
        paint();
        var m = String((e && e.message) || e);
        if (/permission|NotAllowed/i.test(m)) m = I("push.note.denied");
        setMsg(I("push.fail") + " " + m, false);
      });
    }).catch(function (e) {
      P.busy = false;
      paint();
      setMsg(I("push.fail") + " " + String((e && e.message) || e), false);
    });
  }

  function off() {
    if (P.busy) return;
    P.busy = true;
    var sub = P.sub;
    var endpoint = sub ? sub.endpoint : "";
    var done = function () {
      P.busy = false;
      P.sub = null;
      paint();
      setMsg(I("push.offDone"), true);
    };
    var chain = sub ? sub.unsubscribe() : Promise.resolve(true);
    chain.then(function () {
      if (endpoint && signedIn()) {
        return rest("push_subscriptions?endpoint=eq." + encodeURIComponent(endpoint), "DELETE", undefined, "return=minimal")
          .catch(function () { /* 이미 지워졌으면 그대로 */ });
      }
    }).then(done, done);
  }

  /* ---------------- 알림 띄우기 · 시험 ---------------- */
  function show(title, body, link) {
    if (!P.supported || P.perm !== "granted") return Promise.resolve(false);
    return navigator.serviceWorker.ready.then(function (reg) {
      return reg.showNotification(String(title || "SBPress"), {
        body: String(body || ""),
        tag: "sbpress-notify",
        data: { url: String(link || "#/") },
        icon: "/assets/icon-192.png",
        badge: "/assets/icon-192.png"
      });
    }).then(function () { return true; }).catch(function () { return false; });
  }

  function localTest() {
    show(I("push.testTitle"), I("push.testBody"), "#/desk").then(function (ok) {
      if (ok) setMsg(I("push.testSentLocal"), true);
    });
  }

  function test() {
    if (P.busy) return;
    P.busy = true;
    setMsg(I("push.sending"));
    var t = token();
    var hdr = { apikey: KEY, "Content-Type": "application/json" };
    if (t) hdr.Authorization = "Bearer " + t;
    fetch(fnUrl(), { method: "POST", headers: hdr, body: JSON.stringify({ action: "test" }), cache: "no-store" })
      .then(function (r) { return r.json().then(function (d) { return { status: r.status, d: d || {} }; }); })
      .then(function (out) {
        P.busy = false;
        var d = out.d || {};
        if (out.status === 404) {
          setMsg(I("push.fnMissing"), false);
          localTest();
          return;
        }
        if (out.status >= 400) {
          setMsg(I("push.fail") + " " + (d.error || ("HTTP " + out.status)), false);
          return;
        }
        if (d.configured === false) {
          setMsg((d.hint || I("push.noVapid")), false);
          localTest();
          return;
        }
        if (!d.subscriptions) { setMsg(I("push.needOn"), false); return; }
        if (d.sent > 0) { setMsg(I("push.testSent"), true); return; }
        setMsg(I("push.testFail"), false);
      })
      .catch(function (e) {
        P.busy = false;
        setMsg(I("push.fail") + " " + String((e && e.message) || e), false);
      });
  }

  /* 알림 큐 발송을 함수에 부탁합니다(멘션 저장 직후 등). 실패해도 조용히 넘어갑니다. */
  function drain() {
    var t = token();
    if (!API || !KEY || !t) return Promise.resolve(null);
    return fetch(fnUrl(), {
      method: "POST",
      headers: { apikey: KEY, Authorization: "Bearer " + t, "Content-Type": "application/json" },
      body: JSON.stringify({ drain: true }),
      cache: "no-store"
    }).then(function (r) { return r.json().catch(function () { return null; }); })
      .catch(function () { return null; });
  }

  /* ---------------- 부팅 ---------------- */
  function boot() {
    detect();
    if (window.CRAFT_AUTH && window.CRAFT_AUTH.onChange) {
      window.CRAFT_AUTH.onChange(function () { P.mounted = false; mount(); });
    }
    if (window.CRAFT_I18N && window.CRAFT_I18N.onChange) {
      window.CRAFT_I18N.onChange(function () {
        var old = $("#push-card");
        if (old && old.parentNode) old.parentNode.removeChild(old);
        P.mounted = false;
        mount();
      });
    }
    mount();
  }

  window.CRAFT_PUSH = {
    mount: mount,
    refresh: refresh,
    show: show,
    drain: drain,
    test: test,
    status: function () { return P.status; }
  };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();

/**
 * HANPIT 다국어 (한국어 · English · 日本語) — 모든 화면 공통, 일반 <script>로 <head> 에서 가장 먼저 실행.
 *
 * 화면 코드는 그대로 한국어로 그리고, 여기서 화면에 나타나는 글자를 바로 바꾼다.
 *  - 사전: js/shared/i18n-dict.js  { "한국어 문구": ["English", "日本語"] }
 *    "{0}" 이 들어간 문구는 숫자·이름 자리 — 실제 글에서 그 부분을 그대로 옮겨 넣는다.
 *  - 글자 노드 + placeholder/title/aria-label + 창 제목 + alert/confirm/prompt 문구
 *  - 새로 그려지는 부분은 MutationObserver 로 바로(그리기 전에) 바꾼다
 *  - 사람 이름 등 사전에 없는 글은 그대로 둔다(짧은 낱말을 이름 안에서 바꾸지 않음)
 *  - 언어는 기기(브라우저)마다 저장: localStorage "hanpit.lang"
 * 한국어(기본)면 사전도 안 불러오고 아무것도 하지 않는다(언어 선택 칸만 붙임).
 */
(function () {
  "use strict";
  var KEY = "hanpit.lang";
  var LANGS = [
    ["ko", "한국어"],
    ["en", "English"],
    ["ja", "日本語"]
  ];
  var lang = "ko";
  try {
    var saved = localStorage.getItem(KEY);
    if (saved === "en" || saved === "ja") lang = saved;
  } catch (e) {
    /* ignore */
  }
  window.HANPIT_LANG = lang;
  document.documentElement.lang = lang;
  window.hanpitSetLang = function (next) {
    try {
      localStorage.setItem(KEY, next === "en" || next === "ja" ? next : "ko");
    } catch (e) {
      /* ignore */
    }
    location.reload();
  };

  /* ---------------- 언어 선택 칸 ---------------- */
  var SWITCH_HOSTS = [
    ".hub-actions",
    ".index-topbar .topbar-right",
    "body.page-global-layout .topbar .top-right",
    ".login-card"
  ];
  function switcherHtml() {
    var opts = LANGS.map(function (l) {
      return '<option value="' + l[0] + '"' + (l[0] === lang ? " selected" : "") + ">" + l[1] + "</option>";
    }).join("");
    return opts;
  }
  function mountSwitcher() {
    var cur = document.querySelector(".hanpit-lang");
    if (cur && !(cur.classList.contains("hanpit-lang--float") && SWITCH_HOSTS.some(function (q) { return document.querySelector(q); }))) return;
    if (cur) cur.remove();
    var sel = document.createElement("select");
    sel.className = "hanpit-lang";
    sel.setAttribute("data-i18n-skip", "");
    sel.setAttribute("aria-label", "Language / 언어 / 言語");
    sel.title = "Language / 언어 / 言語";
    sel.innerHTML = switcherHtml();
    sel.addEventListener("change", function () {
      window.hanpitSetLang(sel.value);
    });
    var host = null;
    for (var i = 0; i < SWITCH_HOSTS.length && !host; i += 1) host = document.querySelector(SWITCH_HOSTS[i]);
    if (host) {
      if (host.classList.contains("login-card")) sel.classList.add("hanpit-lang--block");
      host.insertBefore(sel, host.classList.contains("top-right") ? host.firstChild : null);
    } else {
      sel.classList.add("hanpit-lang--float");
      document.body.appendChild(sel);
    }
  }
  // HTML 이 상단 막대 바로 뒤에서 불러 첫 화면부터 자리를 잡게 한다 (DOMContentLoaded 까지 기다리면 버튼들이 밀림)
  window.hanpitMountLangSwitcher = mountSwitcher;
  var css =
    ".hanpit-lang{height:34px;padding:0 26px 0 10px;border:1px solid rgba(255,255,255,.16);border-radius:10px;" +
    "background:rgba(255,255,255,.06) url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='6'%3E%3Cpath d='M0 0l5 6 5-6z' fill='%23aab4c8'/%3E%3C/svg%3E\") no-repeat right 9px center;" +
    "color:#e8edf7;font:700 13px/1 inherit;font-family:inherit;-webkit-appearance:none;appearance:none;cursor:pointer;flex:0 0 auto}" +
    ".hanpit-lang option{color:#111;background:#fff}" +
    ".hanpit-lang--block{display:block;margin:14px auto 0}" +
    ".hanpit-lang--float{position:fixed;left:10px;bottom:10px;z-index:9000;opacity:.75}" +
    ".hanpit-lang--float:hover{opacity:1}" +
    "body.gl-tv-open .hanpit-lang{display:none}";
  var st = document.createElement("style");
  st.textContent = css;
  (document.head || document.documentElement).appendChild(st);
  function whenReady(fn) {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", fn, { once: true });
    else fn();
  }
  whenReady(function () {
    mountSwitcher();
    // 화면 코드가 머리 막대를 다시 그리면(권한 확인 뒤 등) 칸이 사라져 — 계속 확인해서 다시 붙인다
    setInterval(mountSwitcher, 1500);
  });

  if (lang === "ko") return;

  /* ---------------- 사전 불러오기 ---------------- */
  var LI = lang === "en" ? 0 : 1;
  var HANG = /[가-힣]/;
  var exact = null; // Map 정규화 문구 → 번역
  var patterns = []; // [{re, tr}]
  var fragRe = null;
  var fragMap = null;
  var cache = new Map();

  function normKey(s) {
    return String(s).replace(/[ \t ]+/g, " ").replace(/ *\n */g, "\n").trim();
  }
  function escRe(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function buildIndex(dict) {
    exact = new Map();
    fragMap = new Map();
    var frags = [];
    Object.keys(dict).forEach(function (k) {
      var tr = dict[k] && dict[k][LI];
      if (!tr) return;
      var nk = normKey(k);
      if (/\{\d+\}/.test(nk)) {
        var parts = nk.split(/(\{\d+\})/);
        var order = [];
        var src = parts
          .map(function (p) {
            var m = /^\{(\d+)\}$/.exec(p);
            if (m) {
              order.push(Number(m[1]));
              return "([\\s\\S]+?)";
            }
            return escRe(p);
          })
          .join("");
        var literal = nk.replace(/\{\d+\}/g, "");
        if (!HANG.test(literal)) return;
        // 글자가 1~2자뿐인 틀("{0}분", "{0}시")은 이름 같은 한글 글에 잘못 걸리지 않게 숫자·영문 자리만 허용
        var w = literal.replace(/\s/g, "").length;
        patterns.push({ re: new RegExp("^" + src + "$"), order: order, tr: tr, w: literal.length, strict: w <= 2 });
      } else {
        exact.set(nk, tr);
        // 문장 속 조각 바꾸기용 — 이름(2~7자) 안의 낱말을 건드리지 않게 4글자 이상만
        if (nk.length >= 4 && nk.indexOf("\n") < 0) {
          frags.push(nk);
          fragMap.set(nk, tr);
        }
      }
    });
    patterns.sort(function (a, b) {
      return b.w - a.w;
    });
    frags.sort(function (a, b) {
      return b.length - a.length;
    });
    fragRe = frags.length ? new RegExp(frags.map(escRe).join("|"), "g") : null;
  }

  function fillPattern(p, m) {
    return p.tr.replace(/\{(\d+)\}/g, function (_, n) {
      var idx = p.order.indexOf(Number(n));
      var v = idx >= 0 ? m[idx + 1] : "";
      return translateCore(v, true);
    });
  }

  /** 정규화된 한 줄/문장 번역 — 못 찾으면 null */
  function translateCore(s, inner) {
    if (!s || !HANG.test(s)) return s;
    var hit = cache.get(s);
    if (hit !== undefined) return hit;
    var out = exact.get(s);
    if (out === undefined) {
      for (var i = 0; i < patterns.length; i += 1) {
        var m = patterns[i].re.exec(s);
        if (m && patterns[i].strict && m.slice(1).some(function (g) { return HANG.test(g); })) m = null;
        if (m) {
          out = fillPattern(patterns[i], m);
          break;
        }
      }
    }
    if (out === undefined && s.indexOf("\n") >= 0) {
      out = s
        .split("\n")
        .map(function (line) {
          return translateCore(line.trim(), true);
        })
        .join("\n");
    }
    // "대기 3 · 확정 대기" 처럼 · / | 로 이어 붙인 글 — 조각마다 번역
    if (out === undefined && /\s[·|]\s/.test(s)) {
      var segs = s.split(/(\s[·|]\s)/);
      var joined = segs
        .map(function (seg, i) {
          return i % 2 ? seg : translateCore(seg.trim(), true);
        })
        .join("");
      if (joined !== s) out = joined;
    }
    if (out === undefined && fragRe && s.length > 4) {
      fragRe.lastIndex = 0;
      var replaced = s.replace(fragRe, function (f) {
        return fragMap.get(f);
      });
      if (replaced !== s) out = replaced;
    }
    if (out === undefined) out = s;
    if (cache.size > 8000) cache.clear();
    cache.set(s, out);
    return out;
  }

  function translateText(raw) {
    if (raw == null) return raw;
    var str = String(raw);
    if (!exact || !HANG.test(str)) return str;
    var lead = /^\s*/.exec(str)[0];
    var trail = /\s*$/.exec(str)[0];
    var core = normKey(str);
    if (!core) return str;
    var out = translateCore(core, false);
    return out === core ? str : lead + out + trail;
  }
  window.hanpitT = translateText;

  /* ---------------- 화면 바꾸기 ---------------- */
  var SKIP_TAGS = { SCRIPT: 1, STYLE: 1, TEXTAREA: 1, NOSCRIPT: 1, CODE: 1, PRE: 1 };
  var SKIP_SEL = "[data-i18n-skip],[contenteditable=''],[contenteditable='true'],.gl-topic-bar__text,.gl-tv__topic-text";
  var ATTRS = ["placeholder", "title", "aria-label"];

  function skipEl(el) {
    if (!el || el.nodeType !== 1) return false;
    if (SKIP_TAGS[el.tagName]) return true;
    return !!(el.closest && el.closest(SKIP_SEL));
  }
  function doTextNode(n) {
    var v = n.nodeValue;
    if (!v || !HANG.test(v)) return;
    if (skipEl(n.parentNode)) return;
    var t = translateText(v);
    if (t !== v) n.nodeValue = t;
  }
  function doAttrs(el) {
    for (var i = 0; i < ATTRS.length; i += 1) {
      var a = el.getAttribute(ATTRS[i]);
      if (a && HANG.test(a)) {
        var t = translateText(a);
        if (t !== a) el.setAttribute(ATTRS[i], t);
      }
    }
    if (el.tagName === "INPUT" && (el.type === "button" || el.type === "submit") && HANG.test(el.value || "")) {
      el.value = translateText(el.value);
    }
  }
  function walk(root) {
    if (!root) return;
    if (root.nodeType === 3) {
      doTextNode(root);
      return;
    }
    if (root.nodeType !== 1 && root.nodeType !== 9 && root.nodeType !== 11) return;
    if (root.nodeType === 1) {
      if (skipEl(root)) return;
      doAttrs(root);
    }
    var tw = document.createTreeWalker(root, 5 /* ELEMENT | TEXT */, {
      acceptNode: function (node) {
        if (node.nodeType === 1) return SKIP_TAGS[node.tagName] || (node.hasAttribute && node.hasAttribute("data-i18n-skip")) ? 2 : 1;
        return 1;
      }
    });
    var node;
    while ((node = tw.nextNode())) {
      if (node.nodeType === 3) doTextNode(node);
      else doAttrs(node);
    }
  }
  function doTitle() {
    if (HANG.test(document.title)) document.title = translateText(document.title);
  }

  var observer = null;
  function start() {
    walk(document.body);
    doTitle();
    observer = new MutationObserver(function (list) {
      for (var i = 0; i < list.length; i += 1) {
        var m = list[i];
        if (m.type === "characterData") doTextNode(m.target);
        else if (m.type === "attributes") {
          if (m.target.nodeType === 1 && !skipEl(m.target)) doAttrs(m.target);
        } else {
          for (var j = 0; j < m.addedNodes.length; j += 1) walk(m.addedNodes[j]);
          if (m.target === document.head || (m.target.parentNode === document.head)) doTitle();
        }
      }
    });
    observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ATTRS
    });
    reveal();
  }

  /* ---------------- 알림창 ---------------- */
  var nAlert = window.alert;
  var nConfirm = window.confirm;
  var nPrompt = window.prompt;
  window.alert = function (msg) {
    return nAlert.call(window, translateText(msg));
  };
  window.confirm = function (msg) {
    return nConfirm.call(window, translateText(msg));
  };
  window.prompt = function (msg, def) {
    return nPrompt.call(window, translateText(msg), def);
  };

  /* ---------------- 불러오기 (한국어 깜빡임 방지: 준비될 때까지 잠깐 숨김) ---------------- */
  var hide = document.createElement("style");
  hide.textContent = "body{visibility:hidden!important}";
  (document.head || document.documentElement).appendChild(hide);
  var revealed = false;
  function reveal() {
    if (revealed) return;
    revealed = true;
    hide.remove();
  }
  setTimeout(reveal, 2500);

  var build = "";
  try {
    var meta = document.querySelector('meta[name="han-pit-build"]');
    build = meta ? meta.getAttribute("content") || "" : "";
  } catch (e) {
    /* ignore */
  }
  var dictScript = document.createElement("script");
  dictScript.src = "./js/shared/i18n-dict.js" + (build ? "?v=" + encodeURIComponent(build) : "");
  dictScript.onload = function () {
    try {
      buildIndex(window.HANPIT_I18N_DICT || {});
    } catch (e) {
      console.warn("i18n dict:", e);
      reveal();
      return;
    }
    whenReady(start);
  };
  dictScript.onerror = reveal;
  (document.head || document.documentElement).appendChild(dictScript);
})();

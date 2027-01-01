/** bump-app-version.mjs 가 HTML <head> 에 삽입하는 인라인 스니펫 (모듈 로드 전 실행) */

export const CRITICAL_SHELL_STYLE_TAG = `<style id="han-pit-critical-shell">html{color-scheme:dark;background:#060c17}body{margin:0;min-height:100%;background:#060c17;color:#eef2ff}.page-boot-loading{box-sizing:border-box;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;min-height:60vh;padding:24px;background:#060c17}.page-boot-loading--fullscreen{min-height:100vh}.page-boot-spinner{width:32px;height:32px;border-radius:50%;border:3px solid rgba(255,255,255,.12);border-top-color:rgba(77,163,255,.9);animation:han-pit-boot-spin .75s linear infinite}@keyframes han-pit-boot-spin{to{transform:rotate(360deg)}}.page-boot-text{margin:0;font-size:14px;color:rgba(255,255,255,.62)}.layout-canvas-viewport,.canvas.pc-canvas{background:#0a1022}</style>`;

export const BOOT_DISMISS_MARKER = "<!-- han-pit-boot-dismiss -->";

/** 부팅 스피너 안전장치: 정상 로드 시엔 앱 모듈(instantDismissAllBootLoaders)이 제거하고,
 *  JS 로드 실패 등으로 앱이 뜨지 못한 경우에만 타임아웃으로 스피너를 걷어낸다(무한 스피너 방지). */
export function buildBootDismissSnippet() {
  return `${BOOT_DISMISS_MARKER}
<script id="han-pit-boot-dismiss">
(function(){
  function dismiss(){
    var list=document.querySelectorAll(".page-boot-loading,.page-boot-text");
    for(var i=0;i<list.length;i++)list[i].remove();
    ["indexRoot","eventList","app"].forEach(function(id){
      var el=document.getElementById(id);
      if(el)el.dataset.pageBootLoaded="1";
    });
  }
  window.setTimeout(dismiss,15000);
})();
</script>
<!-- /han-pit-boot-dismiss -->`;
}

export const APP_ASSET_FIX_MARKER = "<!-- han-pit-asset-fix -->";

export function buildAppAssetInlineFixSnippet() {
  return `<script id="han-pit-asset-fix">
(function(){
  function appBase(){
    var p=location.pathname||"/";
    var i=p.lastIndexOf("/");
    return i<0?"/":p.slice(0,i+1);
  }
  function appUrl(rel){
    rel=String(rel||"").replace(/^\\.\\//,"");
    return location.origin+appBase()+rel;
  }
  function applyMarks(){
    var meta=document.querySelector('meta[name="han-pit-build"]');
    var tag=meta?String(meta.getAttribute("content")||"").trim():"";
    var q=tag?"?v="+encodeURIComponent(tag):"";
    var url=appUrl("icons/han-pit-wordmark.png")+q;
    document.querySelectorAll("img.app-mark-img").forEach(function(img){
      if(img.getAttribute("src")!==url)img.setAttribute("src",url);
    });
  }
  if(document.readyState==="loading"){
    document.addEventListener("DOMContentLoaded",applyMarks);
  }else{
    applyMarks();
  }
})();
</script>`;
}

export const PERFORMANCE_HINTS_MARKER = "<!-- han-pit-perf-hints -->";

export function buildPerformanceHintsSnippet(v, moduleEntry = "") {
  const mod = String(moduleEntry || "").trim();
  const modulePreload = mod
    ? `\n  <link rel="modulepreload" href="./js/${mod}?v=${v}" crossorigin />`
    : "";
  return `${PERFORMANCE_HINTS_MARKER}
  <link rel="preconnect" href="https://www.gstatic.com" crossorigin />
  <link rel="preconnect" href="https://firebase.googleapis.com" crossorigin />
  <link rel="preconnect" href="https://firestore.googleapis.com" crossorigin />
  <link rel="dns-prefetch" href="https://www.gstatic.com" />${modulePreload}
  <!-- /han-pit-perf-hints -->`;
}

export function buildInlineAppUpdateSnippet(v) {
  return `<script id="han-pit-inline-update">
(function(){
  try{
    document.documentElement.style.backgroundColor="#060c17";
    document.documentElement.style.colorScheme="dark";
  }catch(e){}
  var BUILD="${v}";
  var KEY="hanPitAppVersion";
  var RELOAD_TRY="hanPitReloadTry";
  var meta=document.querySelector('meta[name="han-pit-build"]');
  var pageBuild=meta?String(meta.getAttribute("content")||"").trim():BUILD;
  var lastCheckAt=0;
  var checking=false;
  var swReloadGuard=false;

  function isPwaStandalone(){
    try{
      if(window.navigator.standalone===true)return true;
      if(window.matchMedia){
        if(window.matchMedia("(display-mode: standalone)").matches)return true;
        if(window.matchMedia("(display-mode: fullscreen)").matches)return true;
      }
    }catch(e){}
    return false;
  }

  function isMobileDevice(){
    try{
      return /Android|iPhone|iPad|iPod/i.test(window.navigator.userAgent||"");
    }catch(e){return false;}
  }

  var IS_PWA=isPwaStandalone();
  var IS_FAST_UPDATE=IS_PWA||isMobileDevice();
  var MIN_CHECK_MS=IS_FAST_UPDATE?500:15000;
  var POLL_MS=IS_PWA?20000:(IS_FAST_UPDATE?60000:120000); // 복귀(visibility/focus/pageshow) 때는 즉시 확인하므로 주기 폴링은 느슨하게
  var BOOT_CHECK_MS=100;

  function swScope(){
    var p=location.pathname||"/";
    var i=p.lastIndexOf("/");
    var b=i<0?"/":p.slice(0,i+1);
    return b.endsWith("/")?b:b+"/";
  }

  function persist(ver){
    if(!ver)return;
    try{localStorage.setItem(KEY,String(ver));}catch(e){}
  }

  function syncBustParam(ver){
    if(!ver)return;
    var loc=new URL(location.href);
    if(loc.searchParams.get("_hanpit_v")===ver)return;
    loc.searchParams.set("_hanpit_v",ver);
    try{history.replaceState(null,"",loc.toString());}catch(e){}
  }

  // 버전 번호만 새것이고 화면 파일(HTML)은 아직 예전 것이면(github.io 는 둘을 따로 최대 10분 캐시)
  // 새로고침해도 그대로다 — 같은 버전은 30초·1분·2분·4분·5분 간격으로만 다시 시도해 무한 새로고침을 막는다.
  function takeReloadTurn(ver){
    var now=Date.now(),t=null;
    try{t=JSON.parse(sessionStorage.getItem(RELOAD_TRY)||"null");}catch(e){}
    var n=t&&t.v===ver?Number(t.n)||1:0;
    if(n){
      var gap=now-Number(t.at||0);
      if(gap>=0&&gap<Math.min(300000,30000*Math.pow(2,n-1)))return false;
    }
    try{sessionStorage.setItem(RELOAD_TRY,JSON.stringify({v:ver,n:Math.min(n+1,9),at:now}));}catch(e){}
    return true;
  }

  function reloadBlocked(){
    // 배치확인 대기·저장 중·입력 중에는 새로고침을 미룬다 — 다음 폴링/복귀 때 다시 시도
    try{
      if(typeof window.hanPitAutoReloadBlocked==="function"&&window.hanPitAutoReloadBlocked())return true;
      // QR 착석 확인 스캐너가 열려 있으면 (카메라·서버 확인 중) 새로고침으로 끊지 않는다
      if(document.querySelector(".hp-qrscan"))return true;
      var ae=document.activeElement;
      if(ae&&(ae.tagName==="TEXTAREA"||(ae.tagName==="INPUT"&&!/^(button|checkbox|radio|submit)$/i.test(ae.type||""))))return true;
    }catch(e){}
    return false;
  }

  function reloadTo(ver){
    ver=String(ver||"").trim();
    if(!ver||ver===pageBuild)return false;
    if(reloadBlocked())return false;
    if(!takeReloadTurn(ver))return false;
    persist(ver);
    var loc=new URL(location.href);
    loc.searchParams.set("_hanpit_v",ver);
    if(IS_PWA)loc.searchParams.set("_hanpit_pwa",String(Date.now()));
    location.replace(loc.toString());
    return true;
  }

  function syncManifestForPwa(){
    if(!IS_PWA)return Promise.resolve();
    return fetch("./manifest.json?t="+Date.now(),{cache:"no-store",credentials:"same-origin"})
      .then(function(r){return r.ok?r.json():null;})
      .then(function(m){
        if(!m)return;
        var start=String(m.start_url||"").trim();
        if(start){
          try{localStorage.setItem("hanPitManifestStartUrl",start);}catch(e){}
        }
      })
      .catch(function(){});
  }

  if(pageBuild){
    persist(pageBuild);
    syncBustParam(pageBuild);
  }

  function activateWaitingWorker(worker){
    if(!worker)return;
    try{
      if(typeof worker.postMessage==="function"){
        worker.postMessage({type:"HAN_PIT_SKIP_WAITING"});
      }
    }catch(e){}
    try{
      if(typeof worker.skipWaiting==="function")worker.skipWaiting();
    }catch(e){}
  }

  function wireSwRegistration(reg){
    if(!reg||reg.__hanPitUpdateWired)return;
    reg.__hanPitUpdateWired=true;
    if(reg.waiting)activateWaitingWorker(reg.waiting);
    reg.addEventListener("updatefound",function(){
      var installing=reg.installing;
      if(!installing)return;
      installing.addEventListener("statechange",function(){
        if(installing.state!=="installed")return;
        if(reg.waiting)activateWaitingWorker(reg.waiting);
        if(navigator.serviceWorker.controller)checkRemoteVersion(true);
      });
    });
  }

  function registerSwOnly(){
    if(!("serviceWorker" in navigator))return;
    var run=function(){
      navigator.serviceWorker.register("./firebase-messaging-sw.js",{scope:swScope()})
        .then(function(reg){
          wireSwRegistration(reg);
          if(typeof reg.update==="function")reg.update();
        })
        .catch(function(){});
    };
    if(IS_PWA){
      run();
      return;
    }
    if(typeof requestIdleCallback==="function"){
      requestIdleCallback(run,{timeout:8000});
    }else{
      setTimeout(run,2000);
    }
  }

  function updateSw(){
    if(!("serviceWorker" in navigator)||!navigator.serviceWorker.getRegistration)return;
    navigator.serviceWorker.getRegistration().then(function(reg){
      if(reg&&typeof reg.update==="function"){
        var p=reg.update();
        if(p&&typeof p.catch==="function")p.catch(function(){});
      }
      if(reg)wireSwRegistration(reg);
    }).catch(function(){});
  }

  function checkRemoteVersion(force){
    if(!pageBuild||checking)return;
    var host=String(location.hostname||"").toLowerCase();
    if(host==="localhost"||host==="127.0.0.1"||host==="0.0.0.0")return;
    var now=Date.now();
    if(!force&&now-lastCheckAt<MIN_CHECK_MS)return;
    lastCheckAt=now;
    checking=true;
    fetch("./app-version.json?t="+now,{cache:"no-store",credentials:"same-origin"})
      .then(function(r){return r.ok?r.json():null;})
      .then(function(d){
        checking=false;
        var remote=String((d&&(d.v||d.version))||"").trim();
        if(!remote||remote===pageBuild){
          if(remote)persist(remote);
          syncBustParam(remote||pageBuild);
          return syncManifestForPwa();
        }
        updateSw();
        reloadTo(remote);
        return syncManifestForPwa();
      })
      .catch(function(){checking=false;});
  }

  function onResume(force){
    if(document.visibilityState==="hidden")return;
    updateSw();
    checkRemoteVersion(force===true||IS_PWA);
  }

  // 출근하기처럼 되돌리기 어려운 중요한 쓰기 직전에, 백그라운드 폴링을 기다리지 않고
  // 즉시 한 번 더 버전을 확인한다 — 오래 열어둔 탭이 자동 갱신을 놓쳤어도 여기서 걸러낸다.
  function ensureFreshBuild(){
    var host=String(location.hostname||"").toLowerCase();
    if(!pageBuild||host==="localhost"||host==="127.0.0.1"||host==="0.0.0.0"){
      return Promise.resolve(true);
    }
    return fetch("./app-version.json?t="+Date.now(),{cache:"no-store",credentials:"same-origin"})
      .then(function(r){return r.ok?r.json():null;})
      .then(function(d){
        var remote=String((d&&(d.v||d.version))||"").trim();
        if(!remote||remote===pageBuild)return true;
        updateSw();
        // 새로고침을 못 하는 상황(방금 시도함·입력 중)이면 막지 않는다 — 막으면 출근하기가 아무 반응 없이 끝난다
        return !reloadTo(remote);
      })
      .catch(function(){return true;});
  }
  window.hanPitEnsureFreshBuild=ensureFreshBuild;

  if("serviceWorker" in navigator){
    navigator.serviceWorker.addEventListener("controllerchange",function(){
      if(swReloadGuard)return;
      swReloadGuard=true;
      updateSw();
      checkRemoteVersion(true);
      if(IS_PWA){
        setTimeout(function(){
          try{
            var stored=localStorage.getItem(KEY)||"";
            if(stored&&stored!==pageBuild)reloadTo(stored);
          }catch(e){}
        },300);
      }
    });
    navigator.serviceWorker.addEventListener("message",function(ev){
      var msg=ev&&ev.data;
      if(!msg||msg.type!=="HAN_PIT_SW_ACTIVATED")return;
      onResume(true);
    });
  }

  registerSwOnly();
  if(IS_PWA)void syncManifestForPwa();
  setTimeout(function(){checkRemoteVersion(true);},BOOT_CHECK_MS);
  setInterval(function(){
    if(document.visibilityState!=="hidden")checkRemoteVersion(false);
  },POLL_MS);
  document.addEventListener("visibilitychange",function(){onResume(true);});
  window.addEventListener("pageshow",function(){onResume(true);});
  window.addEventListener("focus",function(){onResume(true);});
})();
</script>`;
}

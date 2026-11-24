/* 품은 화면 안에서 가장 먼저 실행되는 shim — docs/ARCHITECTURE.md §5.2, §5.4
 * 이 파일은 번들되지 않고 문자열 그대로(?raw) iframe <head> 맨 앞에 들어간다. 바로 뒤에 에이전트가 이어진다.
 * 함수 하나로 끝나야 하며 바깥 변수에 의존하지 않는다.
 *   map    : 가상 절대 URL → Blob URL
 *   base   : 이 문서의 가상 URL (https://pkg.manna/index.html)
 *   pages  : 패키지 안 HTML 페이지 → 미리 처리한 HTML (상대 경로를 그 페이지 기준으로 바꿔 둔 것). iframe 에 넣을 때 쓴다
 *   src    : 이 shim 의 소스 — 하위 페이지(iframe)에도 같은 shim 을 넣는다
 *   nested : 하위 페이지(엔트리 문서 안의 iframe)에서 도는가
 *   store  : 화면의 localStorage — 테라리움이 기억해 둔 것 (엔트리만)
 */
(function (map, base, pages, src, nested, store) {
  'use strict';
  var PKG = 'https://pkg.manna/';
  var PASS = /^(blob:|data:|javascript:|about:|mailto:|tel:|#)/i;
  var SLOT = '<script data-manna-shim=""><\/script>';
  var misses = [];
  var seenMiss = {};
  pages = pages || {};

  /** 찾지 못한 패키지 파일 — 하위 페이지는 엔트리 문서에 모아 테라리움에 알린다 */
  function report(abs) {
    if (seenMiss[abs]) return;
    seenMiss[abs] = 1;
    misses.push({ url: decodeURIComponent(abs.slice(PKG.length)), at: Date.now() });
    if (nested) {
      try { return window.parent.__manna.report(abs); } catch (e) { /* 엔트리에 닿지 못함 */ }
    }
    try { window.parent.postMessage({ manna: 'miss', url: abs }, '*'); } catch (e) { /* 무시 */ }
  }

  function absOf(ref) {
    try { return new URL(String(ref), base).href; } catch (e) { return null; }
  }

  function resolve(ref) {
    if (ref == null) return ref;
    var s = String(ref);
    if (!s || PASS.test(s)) return ref;
    var abs = absOf(s);
    if (!abs) return ref;
    var noHash = abs.split('#')[0];
    var hit = map[abs] || map[noHash] || map[noHash.split('?')[0]];
    if (hit) return hit;
    if (abs.indexOf(PKG) === 0) report(abs);
    return ref;
  }

  function patchProp(proto, prop) {
    var d = proto && Object.getOwnPropertyDescriptor(proto, prop);
    if (!d || !d.set) return;
    Object.defineProperty(proto, prop, {
      configurable: true,
      enumerable: d.enumerable,
      get: d.get,
      set: function (v) { d.set.call(this, resolve(v)); },
    });
  }

  patchProp(HTMLScriptElement.prototype, 'src');
  patchProp(HTMLImageElement.prototype, 'src');
  patchProp(HTMLSourceElement.prototype, 'src');
  patchProp(HTMLMediaElement.prototype, 'src');
  patchProp(HTMLLinkElement.prototype, 'href');
  patchProp(HTMLVideoElement.prototype, 'poster');
  patchProp(window.HTMLEmbedElement && HTMLEmbedElement.prototype, 'src');
  patchProp(window.HTMLObjectElement && HTMLObjectElement.prototype, 'data');
  patchProp(window.HTMLFrameElement && HTMLFrameElement.prototype, 'src');

  /* 패키지 안 페이지를 iframe 에 — 미리 처리한 HTML 에 이 shim 을 넣어 srcdoc 으로. 엔트리와 같은 origin 을 이어받고,
     하위 문서 안의 상대 경로 · 동적 로드도 그 페이지 기준으로 풀린다. 그 밖의 주소는 다른 파일처럼 Blob URL 로 */
  function framed(html, url) {
    var boot = '<script>(function(){var P=window.parent.__manna;(' + src + ')(P.map,' + JSON.stringify(url).replace(/</g, '\\u003c') +
      ',P.pages,P.src,true);})();<\/script>';
    return html.indexOf(SLOT) >= 0 ? html.replace(SLOT, function () { return boot; }) : boot + html;
  }
  var frameSrc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'src');
  var srcdocProp = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'srcdoc');
  var setAttr = Element.prototype.setAttribute;
  var removeAttr = Element.prototype.removeAttribute;
  function setFrame(el, v, setNative) {
    var abs = v == null || PASS.test(String(v)) ? null : absOf(v);
    var page = abs && src ? pages[abs.split('#')[0].split('?')[0]] : null;
    if (page != null) {
      el.__mannaSrc = String(v);
      srcdocProp.set.call(el, framed(page, abs));
      return;
    }
    // 전에 넣은 페이지를 걷어야 새 주소가 뜬다 (srcdoc 이 src 보다 앞선다)
    if (el.__mannaSrc != null) removeAttr.call(el, 'srcdoc');
    el.__mannaSrc = null;
    setNative(resolve(v));
  }
  if (frameSrc && frameSrc.set && srcdocProp) {
    Object.defineProperty(HTMLIFrameElement.prototype, 'src', {
      configurable: true,
      enumerable: frameSrc.enumerable,
      get: function () { return this.__mannaSrc != null ? absOf(this.__mannaSrc) : frameSrc.get.call(this); },
      set: function (v) {
        var el = this;
        setFrame(el, v, function (r) { frameSrc.set.call(el, r); });
      },
    });
  }

  var URL_ATTR = { src: 1, href: 1, poster: 1, data: 1 };
  var URL_TAGS = { SCRIPT: 1, IMG: 1, SOURCE: 1, VIDEO: 1, AUDIO: 1, LINK: 1, TRACK: 1, EMBED: 1, FRAME: 1, OBJECT: 1 };
  Element.prototype.setAttribute = function (name, value) {
    var n = String(name).toLowerCase();
    var el = this;
    if (n === 'src' && el.tagName === 'IFRAME' && srcdocProp) return setFrame(el, value, function (r) { setAttr.call(el, name, r); });
    if (URL_ATTR[n] && URL_TAGS[el.tagName] && (n !== 'data' || el.tagName === 'OBJECT')) value = resolve(value);
    return setAttr.call(el, name, value);
  };

  /* HTML 문자열로 넣은 요소(innerHTML · insertAdjacentHTML · DOMParser 등)는 위의 setter 를 거치지 않는다 —
     DOM 변화를 지켜보다가 들어온 요소 · 바뀐 속성의 주소를 바꾼다. 이미 바꾼 주소(blob:)는 그대로 둔다 */
  function cssUrls(text) {
    return text.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, function (all, q, u) {
      var r = resolve(u.trim());
      return r === u.trim() ? all : 'url(' + q + r + q + ')';
    });
  }
  function srcsetOf(v) {
    return v.split(',').map(function (part) {
      var m = /^(\s*)(\S+)(.*)$/.exec(part);
      return m ? m[1] + resolve(m[2]) + m[3] : part;
    }).join(',');
  }
  var SVG_HREF = { IMAGE: 1, USE: 1, FEIMAGE: 1 };
  function fixAttr(el, name) {
    var tag = el.tagName.toUpperCase();
    if (name === 'href' && SVG_HREF[tag] && !el.hasAttribute('href')) name = 'xlink:href';
    var v = el.getAttribute(name);
    if (v == null || v === '') return;
    if (tag === 'IFRAME') {
      // 문자열로 넣은 <iframe src="sub/page.html"> — 속성으로 준 것과 같이 처리
      if (name === 'src' && el.__mannaSrc == null && !PASS.test(v)) setFrame(el, v, function (r2) { if (r2 !== v) setAttr.call(el, 'src', r2); });
      return;
    }
    var r = v;
    if (name === 'style') r = v.indexOf('url(') >= 0 ? cssUrls(v) : v;
    else if (name === 'srcset') r = tag === 'IMG' || tag === 'SOURCE' ? srcsetOf(v) : v;
    else if (name === 'href' || name === 'xlink:href') {
      if (tag === 'LINK' || SVG_HREF[tag]) r = resolve(v);
    } else if (URL_TAGS[tag] && (name !== 'data' || tag === 'OBJECT')) r = resolve(v);
    if (r !== v) setAttr.call(el, name, r);
  }
  var WATCH = ['src', 'srcset', 'href', 'xlink:href', 'poster', 'data', 'style'];
  var WATCH_SEL = '[src],[srcset],[href],[poster],[data],[style*="url("],style';
  function fixTree(root) {
    if (root.nodeType !== 1) return;
    var list = [root].concat(Array.prototype.slice.call(root.querySelectorAll(WATCH_SEL)));
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      if (el.tagName === 'STYLE') {
        var t = el.textContent;
        if (t.indexOf('url(') >= 0) {
          var c = cssUrls(t);
          if (c !== t) el.textContent = c;
        }
        continue;
      }
      for (var k = 0; k < WATCH.length; k++) if (el.hasAttribute(WATCH[k])) fixAttr(el, WATCH[k]);
    }
  }
  if (window.MutationObserver) {
    new MutationObserver(function (records) {
      for (var i = 0; i < records.length; i++) {
        var rec = records[i];
        if (rec.type === 'attributes') fixAttr(rec.target, rec.attributeName);
        else for (var j = 0; j < rec.addedNodes.length; j++) fixTree(rec.addedNodes[j]);
      }
    }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: WATCH });
  }

  /* 문서에 처음부터 있던 <iframe src="sub/page.html"> — 로더가 data-manna-src 로 옮겨 두었다 */
  function staticFrames() {
    var list = document.querySelectorAll('iframe[data-manna-src]');
    for (var i = 0; i < list.length; i++) {
      var f = list[i];
      var v = f.getAttribute('data-manna-src');
      removeAttr.call(f, 'data-manna-src');
      f.src = v;
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', staticFrames);
  else staticFrames();

  var nativeFetch = window.fetch;
  if (nativeFetch) {
    window.fetch = function (input, init) {
      if (typeof input === 'string' || input instanceof URL) input = resolve(String(input));
      else if (input && input.url) {
        var r = resolve(input.url);
        if (r !== input.url) input = new Request(r, input);
      }
      return nativeFetch.call(this, input, init);
    };
  }

  var xhrOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    var args = Array.prototype.slice.call(arguments);
    args[1] = resolve(url);
    return xhrOpen.apply(this, args);
  };

  if (window.Worker) {
    var NativeWorker = window.Worker;
    window.Worker = function (url, opts) { return new NativeWorker(resolve(url), opts); };
    window.Worker.prototype = NativeWorker.prototype;
  }

  /* srcdoc 안에서는 주소가 about:srcdoc 이라 pushState · replaceState 에 준 주소가 거부된다(SecurityError).
     화면 상태를 주소에 남기는 화면도 그대로 돌게 — 주소 없이 상태만 바꾼다 */
  ['pushState', 'replaceState'].forEach(function (k) {
    var orig = history[k];
    if (!orig) return;
    history[k] = function (state, title, url) {
      try {
        return orig.apply(history, arguments);
      } catch (e) {
        if (arguments.length < 3 || !e || e.name !== 'SecurityError') throw e;
        return orig.call(history, state, title);
      }
    };
  });

  /* 패키지 안 다른 페이지로 가는 링크 — srcdoc 에서는 그대로 따라가면 깨진다. 엔트리는 부모(테라리움)에게 그 페이지를 열어 달라고 하고,
     하위 페이지는 자기 iframe 에 그 페이지를 넣는다. 화면 스크립트가 먼저 처리(preventDefault)한 클릭은 건드리지 않는다. */
  window.addEventListener('click', function (e) {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!a || (a.target && a.target !== '_self')) return;
    var href = a.getAttribute('href');
    if (!href || href.charAt(0) === '#') return;
    var abs = absOf(href);
    if (!abs) return;
    var pagePath = abs.split('#')[0].split('?')[0];
    if (pagePath.indexOf(PKG) !== 0 || !/\.html?$/i.test(pagePath) || !map[pagePath]) return;
    e.preventDefault();
    if (nested) {
      try { window.frameElement.src = abs; } catch (err) { /* 무시 */ }
      return;
    }
    try { window.parent.postMessage({ manna: 'navigate', url: abs }, '*'); } catch (err) { /* 무시 */ }
  });

  /* 저장소 — 화면은 테라리움과 다른 출처(sandbox)라 브라우저의 localStorage · sessionStorage · 쿠키를 쓸 수 없다.
     같은 모양의 것을 대신 둔다. localStorage 는 테라리움이 화면마다 기억한다(바뀌면 알린다). 하위 페이지는 엔트리 것을 같이 쓴다 */
  function makeStorage(data, onChange) {
    var api = {
      getItem: function (k) { k = String(k); return Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null; },
      setItem: function (k, v) { data[String(k)] = String(v); if (onChange) onChange(); },
      removeItem: function (k) { k = String(k); if (Object.prototype.hasOwnProperty.call(data, k)) { delete data[k]; if (onChange) onChange(); } },
      clear: function () { for (var k in data) delete data[k]; if (onChange) onChange(); },
      key: function (i) { var ks = Object.keys(data); return i >= 0 && i < ks.length ? ks[i] : null; },
    };
    if (!window.Proxy) return api;
    return new Proxy(api, {
      get: function (t, k) {
        if (k === 'length') return Object.keys(data).length;
        if (typeof k !== 'string' || Object.prototype.hasOwnProperty.call(api, k)) return t[k];
        return Object.prototype.hasOwnProperty.call(data, k) ? data[k] : undefined;
      },
      set: function (t, k, v) { api.setItem(k, v); return true; },
      deleteProperty: function (t, k) { api.removeItem(k); return true; },
      has: function (t, k) { return Object.prototype.hasOwnProperty.call(api, k) || Object.prototype.hasOwnProperty.call(data, k); },
      ownKeys: function () { return Object.keys(data); },
      getOwnPropertyDescriptor: function (t, k) {
        return Object.prototype.hasOwnProperty.call(data, k) ? { value: data[k], writable: true, enumerable: true, configurable: true } : undefined;
      },
    });
  }
  function nativeWorks(name) {
    try { return !!window[name] && (window[name].getItem('__terr'), true); } catch (e) { return false; }
  }
  var storage = null;
  if (nested) {
    try { storage = window.parent.__manna.storage; } catch (e) { /* 엔트리에 닿지 못함 */ }
  }
  if (!storage) {
    var lsData = {};
    if (store) for (var sk in store) if (Object.prototype.hasOwnProperty.call(store, sk)) lsData[sk] = String(store[sk]);
    var saveTimer = 0;
    var onLs = function () {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(function () {
        try { window.parent.postMessage({ manna: 'storage', data: lsData }, '*'); } catch (e) { /* 무시 */ }
      }, 300);
    };
    var cookies = {};
    storage = { local: makeStorage(lsData, onLs), session: makeStorage({}, null), cookies: cookies };
  }
  if (!nativeWorks('localStorage')) {
    try { Object.defineProperty(window, 'localStorage', { configurable: true, get: function () { return storage.local; } }); } catch (e) { /* 무시 */ }
  }
  if (!nativeWorks('sessionStorage')) {
    try { Object.defineProperty(window, 'sessionStorage', { configurable: true, get: function () { return storage.session; } }); } catch (e) { /* 무시 */ }
  }
  (function () {
    try { document.cookie; return; } catch (e) { /* 출처가 없다 — 대신 둔다 */ }
    try {
      Object.defineProperty(document, 'cookie', {
        configurable: true,
        get: function () { return Object.keys(storage.cookies).map(function (k) { return k + '=' + storage.cookies[k]; }).join('; '); },
        set: function (v) {
          var first = String(v).split(';')[0];
          var i = first.indexOf('=');
          if (i < 0) return;
          var k = first.slice(0, i).trim();
          var val = first.slice(i + 1).trim();
          if (/;\s*(expires=Thu, 01 Jan 1970|max-age=0)/i.test(String(v))) delete storage.cookies[k];
          else storage.cookies[k] = val;
        },
      });
    } catch (e) { /* 무시 */ }
  })();

  /* 스크립트가 location 으로 패키지 안 다른 페이지로 가려 할 때 — srcdoc 밖으로 나가면 깨진다. 막고 그 페이지를 연다 */
  function pageFor(dest) {
    var path = String(dest).split('#')[0].split('?')[0];
    if (path.indexOf(PKG) === 0) return /\.html?$/i.test(path) && map[path] ? dest : null;
    var rel = path.split('/').pop();
    if (!rel) return null;
    try { rel = decodeURIComponent(rel); } catch (e) { /* 그대로 */ }
    var abs = absOf(rel);
    var p2 = abs && abs.split('#')[0].split('?')[0];
    return p2 && /\.html?$/i.test(p2) && map[p2] ? abs : null;
  }
  if (window.navigation && window.navigation.addEventListener) {
    window.navigation.addEventListener('navigate', function (e) {
      if (!e.cancelable || e.hashChange || e.downloadRequest != null) return;
      if (e.navigationType !== 'push' && e.navigationType !== 'replace') return;
      var to = pageFor(e.destination.url);
      if (!to) return;
      e.preventDefault();
      if (nested) {
        try { window.frameElement.src = to; } catch (err) { /* 무시 */ }
        return;
      }
      try { window.parent.postMessage({ manna: 'navigate', url: to }, '*'); } catch (err) { /* 무시 */ }
    });
  }

  // 일시정지(시계)는 에이전트(agent.ts)가 맡는다
  window.__manna = { resolve: resolve, misses: misses, report: report, map: map, pages: pages, src: src, base: base, storage: storage };

  /* 하위 페이지 — 화면 스크립트보다 먼저 엔트리의 에이전트에 이 창을 알린다(시계 · 클릭 기록 · 단축키 · 피커가 이 안까지) */
  if (nested) {
    try {
      var hook = window.parent.__manna && window.parent.__manna.hookChild;
      if (hook) hook(window);
    } catch (e) { /* 무시 */ }
  }
})

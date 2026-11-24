/* 화면 부트 — 폴더 화면을 테라리움과 다른 프로세스에서 돌리기 위한 첫 문서 (docs/ARCHITECTURE.md §5.1)
 *
 * 작성 프로그램은 화면을 terr-screen://<문서 열쇠>/ 에 띄운다(메인 프로세스가 이 문서를 준다). 테라리움과 출처가 달라
 * Chromium 이 따로 프로세스에 두므로, 화면의 3D · 스크립트가 아무리 무거워도 테라리움 UI(타자 · 패널)와 한 스레드를 나눠 쓰지 않는다.
 * 브라우저로 연 문서는 이 문서를 srcdoc 으로 띄운다(같은 출처).
 *
 * 다른 출처의 문서는 테라리움이 만든 Blob URL 을 읽지 못한다. 그래서 파일 내용(바이트)을 받아 이 문서 안에서
 * Blob URL 을 만들고, 패키지 안 HTML 의 경로를 그 주소로 바꾼 뒤 document.write 로 화면을 연다.
 * 이 파일은 단독 IIFE 로 빌드되어(out/agent/boot.js) srcdoc 에 인라인으로 들어간다.
 */
import { absolutize, lookup, rewriteCss, rewriteSrcset } from '@core';
import type { BootFiles } from './boot-protocol';

const URL_ATTRS: [string, string][] = [
  ['script[src]', 'src'],
  ['link[href]', 'href'],
  ['img[src]', 'src'],
  ['source[src]', 'src'],
  ['video[src]', 'src'],
  ['video[poster]', 'poster'],
  ['audio[src]', 'src'],
  ['track[src]', 'src'],
  ['embed[src]', 'src'],
  ['object[data]', 'data'],
  ['input[type=image][src]', 'src'],
  ['image[href]', 'href'],
  ['use[href]', 'href'],
];

const utf8 = new TextDecoder();

function build(p: BootFiles): string {
  const bytes = new Map<string, Uint8Array>();
  const types = new Map<string, string>();
  for (const [url, type, b] of p.files) {
    bytes.set(url, b);
    types.set(url, type);
  }
  const urls = new Map<string, string>();
  const urlFor = (abs: string): string | undefined => {
    const key = [abs, abs.split('#')[0], abs.split('#')[0].split('?')[0]].find((k) => bytes.has(k));
    if (!key) return undefined;
    const hit = urls.get(key);
    if (hit) return hit;
    const type = types.get(key) || 'application/octet-stream';
    let body: BlobPart = bytes.get(key)! as BlobPart;
    if (type === 'text/css') {
      urls.set(key, 'about:blank'); // 순환 @import 방지
      body = rewriteCss(utf8.decode(bytes.get(key)!), key, urlFor);
    }
    const u = URL.createObjectURL(new Blob([body], { type }));
    urls.set(key, u);
    return u;
  };
  // 시작 페이지도 Blob URL 을 만든다 — 다른 페이지에서 돌아오는 링크를 shim 이 알아보게
  for (const url of bytes.keys()) urlFor(url);
  const isPage = (u: string) => /\.html?$/i.test(u) && bytes.has(u);

  /** 패키지 안 HTML 하나를 그 페이지 주소 기준으로 — 정적 URL · srcset · <style> · style="url()" 를 Blob URL 로.
   *  패키지 안 페이지를 가리키는 <iframe src> 는 shim 이 그 페이지를 srcdoc 으로 넣도록 data-manna-src 로 옮긴다 */
  const processHtml = (url: string) => {
    const dom = new DOMParser().parseFromString(utf8.decode(bytes.get(url)!), 'text/html');
    // <base href> 가 있으면 문서 안 상대 경로의 기준이 바뀐다. 해석에 반영하고, 태그는 지운다(srcdoc 에서는 엉뚱한 곳을 가리킨다)
    const baseEl = dom.querySelector('base[href]');
    const docBase = (baseEl && absolutize(baseEl.getAttribute('href')!, url)) || url;
    baseEl?.remove();
    for (const [sel, attr] of URL_ATTRS) {
      for (const el of Array.from(dom.querySelectorAll(sel))) {
        const abs = absolutize(el.getAttribute(attr)!, docBase);
        const to = abs && lookup(urls, abs);
        if (to) el.setAttribute(attr, to);
      }
    }
    for (const el of Array.from(dom.querySelectorAll('iframe[src]'))) {
      const abs = absolutize(el.getAttribute('src')!, docBase);
      if (!abs) continue;
      if (isPage(abs.split('#')[0].split('?')[0])) {
        el.setAttribute('data-manna-src', abs);
        el.removeAttribute('src');
      } else {
        const to = lookup(urls, abs);
        if (to) el.setAttribute('src', to);
      }
    }
    for (const el of Array.from(dom.querySelectorAll('img[srcset],source[srcset]'))) {
      el.setAttribute('srcset', rewriteSrcset(el.getAttribute('srcset')!, docBase, (x) => lookup(urls, x)));
    }
    for (const el of Array.from(dom.querySelectorAll('style'))) {
      el.textContent = rewriteCss(el.textContent ?? '', docBase, (x) => lookup(urls, x));
    }
    for (const el of Array.from(dom.querySelectorAll('[style*="url("]'))) {
      el.setAttribute('style', rewriteCss(el.getAttribute('style')!, docBase, (x) => lookup(urls, x)));
    }
    return { dom, docBase };
  };
  const serialize = (dom: Document) => (dom.doctype ? `<!DOCTYPE ${dom.doctype.name}>` : '') + dom.documentElement.outerHTML;

  // 하위 페이지 — iframe 에 넣을 때 shim 이 자리(data-manna-shim)에 자기 자신을 그 페이지 기준으로 넣는다
  const pages: Record<string, string> = {};
  for (const url of bytes.keys()) {
    if (!isPage(url)) continue;
    const { dom } = processHtml(url);
    const slot = dom.createElement('script');
    slot.setAttribute('data-manna-shim', '');
    dom.head.prepend(slot);
    pages[url] = serialize(dom);
  }

  const { dom, docBase } = processHtml(p.entry);
  const map: Record<string, string> = {};
  for (const [k, v] of urls) map[k] = v;
  // <script> 안에 들어간다 — 문자열 속 </script> 가 스크립트를 끝내지 않게 < 를 이스케이프
  const arg = (x: unknown) => JSON.stringify(x).replace(/</g, '\\u003c');
  const shimFn = p.shim.trim().replace(/;?\s*$/, '');
  const shim = dom.createElement('script');
  shim.textContent = `(${shimFn})(${arg(map)}, ${arg(docBase)}, ${arg(pages)}, ${arg(shimFn)}, false, ${arg(p.storage ?? null)});`;
  const agent = dom.createElement('script');
  agent.textContent = p.agent;
  dom.head.prepend(shim, agent);
  return serialize(dom);
}

(function boot() {
  const onMsg = (e: MessageEvent) => {
    if (e.source !== window.parent) return;
    const p = (e.data as { __terrBootFiles?: BootFiles } | null)?.__terrBootFiles;
    if (!p) return;
    window.removeEventListener('message', onMsg);
    let html: string;
    try {
      html = build(p);
    } catch (err) {
      window.parent.postMessage({ __terrBoot: 'error', message: String((err as Error)?.message ?? err) }, '*');
      return;
    }
    (window as { __terrScale?: number }).__terrScale = p.scale ?? 1;
    // 같은 창(window)에 화면 문서를 연다 — 만든 Blob URL 은 이 창이 살아 있는 동안 그대로 쓸 수 있다
    document.open();
    document.write(html);
    document.close();
  };
  window.addEventListener('message', onMsg);
  window.parent.postMessage({ __terrBoot: 'ready' }, '*');
})();

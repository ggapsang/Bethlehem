/* URL 화면을 받은 사람 쪽에서 — 사이트는 실시간으로 띄울 수 없으니 Comment 를 달 때 찍은 그림과 녹화한 클립의 모음으로 보인다.
 * 카드는 글(번호 · 제목 전체 · 누가 · 언제) → 그림 · 클립 차례. 오른쪽 아래 모서리를 끌어 크기를 바꾸고(두 번 누르면 되돌림),
 * 머리줄의 아이콘으로 한꺼번에 작게 · 보통 · 크게. 크기는 문서 · 화면마다 이 브라우저에 기억한다.
 * 하나를 누르면 목록 대신 그 Comment 하나를 펼쳐 본다 — 글이 위, 그림 · 영상은 남은 높이에 맞춰 아래. 한 화면에 다 보이게.
 * ← 목록 · Esc · 브라우저 뒤로로 목록에 돌아가고, ← → 로 앞뒤 Comment.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { ArrowLeft, ChevronDown, ChevronLeft, ChevronRight, ExternalLink, Film, Grid2x2, Grid3x3, Image as ImageIcon, Square } from 'lucide-preact';
import type { Annotation, Screen, ScreenVersion } from '@core';
import { displayNo } from '@core';
import type { Host } from '../host';
import { toggleGroup } from '../actions';
import { commentSections, groupName } from '../groups';
import { isTyping } from '../keys';
import { annotations, doc, groupView, popHidden, rev, selected, showDone } from '../store';
import { Detail, DetailTools } from '../ui/Popover';
import { AnnImages } from '../ui/AnnImages';
import { Who } from '../ui/Who';
import { useBlobUrl } from './media';

const ICON = { size: 16, strokeWidth: 1.5 };
/** 카드 사이 — CSS 의 .gal-grid gap 과 같다 */
const GAP = 16;
/** 한꺼번에 고르는 카드 폭 — 이 폭에 가깝게 한 줄을 고르게 나눈다 */
const BASE = { s: 260, m: 360, l: 560 } as const;
type Base = keyof typeof BASE;
const MIN_W = 200;
const MIN_H = 120;

interface Sizes {
  base?: Base;
  /** 끌어서 바꾼 카드 — Comment id 마다 폭 · 높이(px) */
  cards?: Record<string, { w: number; h: number }>;
}
const sizesKey = (docId: string, scrId: string) => `terr.galCards.${docId}.${scrId}`;
function loadSizes(k: string): Sizes {
  try {
    const s = JSON.parse(localStorage.getItem(k) ?? '{}') as Sizes;
    return s && typeof s === 'object' ? s : {};
  } catch {
    return {};
  }
}
function saveSizes(k: string, s: Sizes): void {
  try {
    if (!s.base && !Object.keys(s.cards ?? {}).length) localStorage.removeItem(k);
    else localStorage.setItem(k, JSON.stringify(s));
  } catch {
    /* 파일 주소 · 막힌 저장소 — 이번에만 */
  }
}

const cardTitle = (a: Annotation) => a.title || a.body.split('\n').find((l) => l.trim())?.replace(/^[#>\-*\s[\]x]+/, '') || '제목 없음';

function Shot({ a }: { a: Annotation }) {
  const src = useBlobUrl(a.shot?.sha, 'image/jpeg');
  const sh = a.shot;
  if (!sh) return null;
  const b = sh.box;
  return (
    <div class="gal-shot" style={{ aspectRatio: `${sh.w} / ${sh.h}` }}>
      {src && <img src={src} alt={`${a.title ?? 'Comment'} — 달 때 찍은 화면`} draggable={false} />}
      {b && <div class="gal-box" style={{ left: `${b.x * 100}%`, top: `${b.y * 100}%`, width: `${b.w * 100}%`, height: `${b.h * 100}%` }} />}
    </div>
  );
}

function ClipVideo({ sha, type, w, h }: { sha: string; type: string; w: number; h: number }) {
  const src = useBlobUrl(sha, type);
  return src ? <video class="gal-clip" src={src} controls loop muted playsInline autoPlay style={{ aspectRatio: `${w} / ${h}` }} /> : null;
}

const ratio = (w?: number, h?: number) => (w && h ? w / h : 16 / 9);

function Card({ a, scr, g, last, width, size, maxW, onOpen, onSize }: {
  a: Annotation; scr: Screen; g?: string; last: boolean; width: number; size?: { w: number; h: number }; maxW: number;
  onOpen: () => void; onSize: (s: { w: number; h: number } | null) => void;
}) {
  const [live, setLive] = useState<{ w: number; h: number } | null>(null);
  const sz = live ?? size;
  const clips = a.clips ?? [];
  /* 오른쪽 아래 모서리를 끌어 폭 · 높이. 움직이지 않고 놓으면(두 번 누르기의 한 번) 그대로 둔다 */
  const onResize = (e: PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const handle = e.currentTarget as HTMLElement;
    const card = handle.closest('.gal-item') as HTMLElement;
    const r = card.getBoundingClientRect();
    handle.setPointerCapture(e.pointerId);
    document.body.classList.add('is-card-sizing');
    let cur: { w: number; h: number } | null = null;
    const move = (ev: PointerEvent) => {
      cur = {
        w: Math.round(Math.min(Math.max(MIN_W, r.width + ev.clientX - e.clientX), Math.max(MIN_W, maxW))),
        h: Math.round(Math.max(MIN_H, r.height + ev.clientY - e.clientY)),
      };
      setLive(cur);
    };
    const up = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      handle.removeEventListener('pointercancel', up);
      document.body.classList.remove('is-card-sizing');
      setLive(null);
      if (cur) onSize(cur);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
  };
  return (
    <article
      class={`gal-item ${last ? 'is-last' : ''} ${sz ? 'has-size' : ''} ${live ? 'is-sizing' : ''}`}
      data-id={a.id}
      style={sz ? { width: `${Math.min(sz.w, maxW || sz.w)}px`, height: `${sz.h}px` } : { width: `${width}px` }}
    >
      <button type="button" class="gal-main" onClick={onOpen}>
        <div class="gal-cap">
          <span class="no">{displayNo(scr, a)}</span>
          <span class="gal-title">{cardTitle(a)}</span>
        </div>
        <div class="gal-sub">
          <Who a={a} />
          <span class="grow" />
          {g && <span class="chip chip-group" title="그룹">{g}</span>}
          {(a.images?.length ?? 0) > 0 && <span class="badge-icon"><ImageIcon {...ICON} size={14} /> {a.images!.length}</span>}
          {clips.length > 0 && <span class="badge-icon"><Film {...ICON} size={14} /> {clips.length}</span>}
        </div>
      </button>
      {(a.shot || clips.length > 0) && (
        <div class="gal-card-media">
          {a.shot && (
            <button type="button" class="gal-m gal-shot-btn" tabIndex={-1} aria-hidden="true" style={{ '--r': String(ratio(a.shot.w, a.shot.h)) }} onClick={onOpen}>
              <Shot a={a} />
            </button>
          )}
          {clips.map((c) => (
            <div key={c.id} class="gal-m" style={{ '--r': String(ratio(c.w, c.h)) }}>
              <ClipVideo sha={c.sha} type={c.type} w={c.w} h={c.h} />
            </div>
          ))}
        </div>
      )}
      <AnnImages images={a.images} class="gal-imgs" />
      <span class="gal-rs" aria-hidden="true" title="끌어서 크기 · 두 번 눌러 되돌리기" onPointerDown={onResize} onDblClick={(e) => (e.stopPropagation(), onSize(null))} />
    </article>
  );
}

/** 펼친 Comment 하나 — 위에 ← 목록 · 번호 · 앞뒤, 그 아래 글, 그림 · 영상은 남은 높이에 맞춘다 */
function GalleryView({ a, host, scr, order, g, onBack }: { a: Annotation; host: Host; scr: Screen; order: Annotation[]; g?: string; onBack: () => void }) {
  const ref = useRef<HTMLElement>(null);
  const i = order.findIndex((x) => x.id === a.id);
  const prev = i > 0 ? order[i - 1] : null;
  const next = i >= 0 && i < order.length - 1 ? order[i + 1] : null;
  const go = (x: Annotation | null) => {
    if (!x) return;
    selected.value = x.id;
    popHidden.value = false;
  };
  const goRef = useRef({ prev, next });
  goRef.current = { prev, next };

  // ← → 앞뒤 Comment (글을 쓰는 중 · 영상을 고른 중에는 그 칸의 것)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.defaultPrevented || isTyping(e)) return;
      if ((e.target as HTMLElement | null)?.closest?.('video, select, .cm-editor')) return;
      const x = e.key === 'ArrowLeft' ? goRef.current.prev : e.key === 'ArrowRight' ? goRef.current.next : undefined;
      if (x === undefined) return;
      e.preventDefault();
      go(x);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  /* 그림 · 영상은 글 아래 남은 높이에 맞춘다 — 한 Comment 가 한 화면에 들게. 너무 좁으면 최소 높이로 두고 스크롤 */
  useLayoutEffect(() => {
    const el = ref.current;
    const sc = el?.closest('.stage-gallery') as HTMLElement | null;
    if (!el || !sc) return;
    const fit = () => {
      const m = el.querySelector('.gal-media') as HTMLElement | null;
      if (!m) return;
      const top = m.getBoundingClientRect().top - sc.getBoundingClientRect().top + sc.scrollTop;
      const avail = Math.max(220, Math.floor(sc.clientHeight - top - 16));
      // 나란히 놓인 그림 · 영상은 비율만큼 폭을 나눠 같은 높이가 된다 — 폭이 모자라 그보다 낮으면 그 높이까지만(아래가 비지 않게)
      const items = [...m.querySelectorAll<HTMLElement>(':scope > .gal-m')];
      const sum = items.reduce((s, x) => s + (parseFloat(x.style.getPropertyValue('--r')) || 1), 0);
      const gap = parseFloat(getComputedStyle(m).columnGap) || 0;
      const byW = sum ? (m.clientWidth - gap * (items.length - 1)) / sum + (m.querySelector('.clip') ? 26 : 0) : avail;
      const h = Math.floor(Math.min(avail, byW));
      if (el.style.getPropertyValue('--media-h') !== `${h}px`) el.style.setProperty('--media-h', `${h}px`);
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(sc);
    const d = el.querySelector('.detail');
    if (d) ro.observe(d);
    return () => ro.disconnect();
  }, [a.id]);

  return (
    <article
      ref={ref}
      class="gal-view"
      data-id={a.id}
      aria-label={`Comment ${displayNo(scr, a)}`}
      onKeyDown={(e) => {
        // 제목 · 본문을 쓰다가도 Esc 한 번이면 목록으로 — 먼저 놓아(blur) 고치던 글을 남긴다
        if (e.key !== 'Escape' || !isTyping(e)) return;
        (document.activeElement as HTMLElement | null)?.blur();
        onBack();
      }}
    >
      <div class="gal-view-bar">
        <button type="button" class="btn btn-secondary btn-bar gal-back-list" title="목록 (Esc)" onClick={onBack}>
          <ArrowLeft {...ICON} /> 목록
        </button>
        <span class={`no ${a.anchor ? '' : 'no-screen'}`}>{displayNo(scr, a)}</span>
        <span class="gal-nav">
          <button type="button" class="btn-icon btn-xs gal-prev" aria-label="이전 Comment" title="이전 (←)" disabled={!prev} onClick={() => go(prev)}><ChevronLeft {...ICON} /></button>
          <span class="gal-pos mono">{i + 1} / {order.length}</span>
          <button type="button" class="btn-icon btn-xs gal-next" aria-label="다음 Comment" title="다음 (→)" disabled={!next} onClick={() => go(next)}><ChevronRight {...ICON} /></button>
        </span>
        {g && <span class="chip chip-group" title="그룹">{g}</span>}
        <span class="grow" />
        <DetailTools a={a} />
      </div>
      <div class="gal-detail">
        <Detail key={a.id} a={a} host={host} view={{ shot: a.shot ? <Shot a={a} /> : null }} />
      </div>
    </article>
  );
}

export function SiteGallery({ host, scr, v, hasCopy, copyLabel = '마지막 사본 보기', onCopy }: { host: Host; scr: Screen; v: ScreenVersion; hasCopy: boolean; copyLabel?: string; onCopy: () => void }) {
  rev.value;
  const all = annotations.value;
  const openId = selected.value && !popHidden.value && all.some((a) => a.id === selected.value) ? selected.value : null;
  // 화면 전체 Comment(anchor 없음)는 찍은 것이 없어도 넣는다 — 크롬 확장의 ＋ Comment. 펼쳐 보는 것은 완료 · 찍은 것 없음이어도 넣는다(앞뒤 차례)
  const hasMedia = (a: Annotation) => !a.anchor || !!a.shot || (a.clips?.length ?? 0) > 0 || (a.images?.length ?? 0) > 0;
  const list = all.filter((a) => a.id === openId || ((showDone.value || !a.done) && hasMedia(a)));
  const rest = all.filter((a) => (showDone.value || !a.done) && !hasMedia(a)).length;
  const gs = doc.value.meta.groups ?? [];
  const grouped = gs.length > 0 && groupView.value;
  // 그룹별로 볼 때 — 패널과 같은 차례(그룹 없음 → 그룹들), 접힌 그룹은 머리만. 캡처가 없는 묶음은 뺀다
  const sections = grouped ? commentSections(list, gs).filter((sec) => sec.cards.length) : [];
  const order = grouped ? sections.flatMap((s) => s.cards) : list;
  const url = v.source?.url ?? '';

  /* 카드 크기 — 문서 · 화면마다 */
  const key = sizesKey(doc.value.id, scr.id);
  const [st, setSt] = useState<{ k: string; s: Sizes }>(() => ({ k: key, s: loadSizes(key) }));
  const sizes = st.k === key ? st.s : loadSizes(key);
  const putSizes = (s: Sizes) => {
    saveSizes(key, s);
    setSt({ k: key, s });
  };
  const base: Base = sizes.base ?? 'm';
  const setCard = (id: string, sz: { w: number; h: number } | null) => {
    const cards = { ...(sizes.cards ?? {}) };
    if (sz) cards[id] = sz;
    else delete cards[id];
    putSizes({ ...sizes, cards });
  };

  /* 폭 — 고른 크기에 가깝게 한 줄을 고르게 나눈다 */
  const root = useRef<HTMLDivElement>(null);
  const [gw, setGw] = useState(0);
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const measure = () => {
      const cs = getComputedStyle(el);
      setGw(Math.max(0, el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight)));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const b = BASE[base];
  const cols = gw ? Math.max(1, Math.floor((gw + GAP) / (b + GAP))) : 1;
  const cw = gw ? Math.max(MIN_W, Math.floor((gw - GAP * (cols - 1)) / cols)) : b;

  /* 목록 ↔ 펼친 보기 — 목록 스크롤 자리를 기억했다가 돌아오면 되살리고, 보던 카드가 보이게 */
  const scrollY = useRef(0);
  const lastOpen = useRef<string | null>(null);
  useEffect(() => {
    const sc = root.current?.parentElement;
    if (!sc) return;
    const onScroll = () => {
      if (!lastOpen.current) scrollY.current = sc.scrollTop;
    };
    sc.addEventListener('scroll', onScroll, { passive: true });
    return () => sc.removeEventListener('scroll', onScroll);
  }, []);
  useLayoutEffect(() => {
    const sc = root.current?.parentElement;
    if (!sc) return;
    if (openId) {
      lastOpen.current = openId;
      sc.scrollTop = 0;
    } else if (lastOpen.current) {
      const id = lastOpen.current;
      lastOpen.current = null;
      sc.scrollTop = scrollY.current;
      sc.querySelector(`.gal-item[data-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest' });
    }
  }, [openId]);

  /* 브라우저 뒤로(마우스 뒤로 단추 · 제스처)로도 목록에 — 펼칠 때 기록을 하나 쌓고, 다른 길로 닫으면 그 기록을 걷는다 */
  const pushed = useRef(false);
  useEffect(() => {
    if (openId && !pushed.current) {
      try {
        history.pushState({ ...(history.state ?? {}), terrGal: true }, '');
        pushed.current = true;
      } catch {
        /* 기록을 쓸 수 없는 곳 — 뒤로만 안 될 뿐 */
      }
    } else if (!openId && pushed.current) {
      pushed.current = false;
      if (history.state?.terrGal) history.back();
    }
  }, [openId]);
  useEffect(() => {
    const onPop = () => {
      if (!pushed.current) return;
      pushed.current = false;
      popHidden.value = true;
    };
    window.addEventListener('popstate', onPop);
    return () => {
      window.removeEventListener('popstate', onPop);
      if (pushed.current && history.state?.terrGal) history.back();
      pushed.current = false;
    };
  }, []);

  const back = () => (popHidden.value = true);
  const open = (a: Annotation) => {
    selected.value = a.id;
    popHidden.value = false;
  };

  const grid = (cards: Annotation[]) => (
    <div class="gal-grid">
      {cards.map((a) => (
        <Card
          key={a.id}
          a={a}
          scr={scr}
          g={grouped ? undefined : groupName(a, gs)}
          last={selected.value === a.id}
          width={cw}
          maxW={gw}
          size={sizes.cards?.[a.id]}
          onOpen={() => open(a)}
          onSize={(s) => setCard(a.id, s)}
        />
      ))}
    </div>
  );

  const cur = openId ? all.find((a) => a.id === openId)! : null;
  return (
    <div class={`gallery ${cur ? 'is-view' : ''}`} ref={root}>
      {cur ? (
        <GalleryView a={cur} host={host} scr={scr} order={order} g={groupName(cur, gs)} onBack={back} />
      ) : (
        listView()
      )}
    </div>
  );

  function listView() {
    return (
    <>
      <div class="gal-head">
        <a class="gal-url mono" href={url} target="_blank" rel="noreferrer" title="사이트를 브라우저로 열기">{url} <ExternalLink {...ICON} size={13} /></a>
        <span class="grow" />
        <span class="muted small"><ImageIcon {...ICON} size={13} /> 캡처 {list.length}{rest > 0 ? ` · 그 밖의 Comment ${rest}` : ''}</span>
        <span class="seg gal-size" role="radiogroup" aria-label="카드 크기">
          {([['s', Grid3x3, '작게'], ['m', Grid2x2, '보통'], ['l', Square, '크게']] as const).map(([k, Icon, label]) => (
            <button
              key={k}
              type="button"
              role="radio"
              class="seg-btn"
              aria-checked={base === k}
              aria-label={`카드 ${label}`}
              title={`카드 ${label} — 끌어서 바꾼 크기도 되돌린다`}
              onClick={() => putSizes({ base: k })}
            >
              <Icon {...ICON} size={15} />
            </button>
          ))}
        </span>
        {hasCopy && <button type="button" class="btn btn-ghost btn-bar" onClick={onCopy}>{copyLabel}</button>}
      </div>
      {list.length === 0 ? (
        <p class="gal-empty muted">캡처가 없습니다.</p>
      ) : grouped ? (
        sections.map((sec) => (
          <section key={sec.id ?? ''} class={`gal-group ${sec.id ? '' : 'is-none'} ${sec.collapsed ? 'is-collapsed' : ''}`} aria-label={`그룹 ${sec.name}`}>
            {sec.id ? (
              <button type="button" class="gal-group-head" aria-expanded={!sec.collapsed} title={sec.collapsed ? '펴기' : '접기'} onClick={() => toggleGroup(sec.id!)}>
                {sec.collapsed ? <ChevronRight {...ICON} /> : <ChevronDown {...ICON} />}
                <span>{sec.name}</span>
                <span class="count">{sec.cards.length}</span>
              </button>
            ) : (
              <div class="gal-group-head">
                <span>{sec.name}</span>
                <span class="count">{sec.cards.length}</span>
              </div>
            )}
            {!sec.collapsed && grid(sec.cards)}
          </section>
        ))
      ) : (
        grid(list)
      )}
    </>
    );
  }
}

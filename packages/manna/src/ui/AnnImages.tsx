/* Comment 에 붙인 그림 — 본문 아래에 차례대로. 누르면 크게 · 다시 누르면 작게 */
import { useState } from 'preact/hooks';
import type { ImageRef } from '@core';
import { useBlobUrl } from '../stage/media';

function Img({ img }: { img: ImageRef }) {
  const src = useBlobUrl(img.sha, img.type);
  const [big, setBig] = useState(false);
  return (
    <button type="button" class={`ann-img ${big ? 'is-big' : ''}`} aria-expanded={big} title={img.name ?? ''} onClick={(e) => (e.stopPropagation(), setBig(!big))}>
      {src ? <img src={src} alt={img.name ?? ''} draggable={false} style={img.w && img.h ? { aspectRatio: `${img.w} / ${img.h}` } : undefined} /> : <span class="ann-img-missing" />}
    </button>
  );
}

/** 그림 한 장 그대로 — 캡처 모음의 펼친 보기에서 남은 높이에 맞춰 담는다 */
export function AnnImage({ img }: { img: ImageRef }) {
  const src = useBlobUrl(img.sha, img.type);
  return src ? <img class="gal-img" src={src} alt={img.name ?? ''} title={img.name ?? ''} draggable={false} /> : <span class="ann-img-missing" />;
}

export function AnnImages({ images, class: cls = '' }: { images?: ImageRef[]; class?: string }) {
  if (!images?.length) return null;
  return (
    <div class={`ann-imgs ${cls}`}>
      {images.map((i) => <Img key={i.sha} img={i} />)}
    </div>
  );
}

/* 찍은 화면 위에 고른 영역 — 내보낸 문서 · Jira 첨부 · 패널의 캡처 보기 · 클립보드 복사가 같은 모양으로 그린다
 *   붉은 상자(그림 폭 640px 마다 1px, 적어도 3px), 상자 바깥은 조금 어둡게. 그림 · 상자 자리는 0~1 (Shot.box)
 *   service worker(OffscreenCanvas)와 패널 · 페이지 어디서든 돈다 */
import type { Region } from '@core';

/** 상자 선 굵기 — 그림 폭에 맞춘다 */
export const boxLine = (w: number) => Math.max(3, Math.round(w / 640));

/** 그림(Blob) → 고른 영역 상자를 그린 PNG. 그림을 읽지 못하면 던진다 */
export async function boxedPng(img: Blob, box?: Region): Promise<Blob> {
  const bmp = await createImageBitmap(img);
  const W = bmp.width;
  const H = bmp.height;
  const cv = new OffscreenCanvas(W, H);
  const g = cv.getContext('2d')!;
  g.drawImage(bmp, 0, 0);
  bmp.close();
  if (box) {
    const x = box.x * W;
    const y = box.y * H;
    const w = box.w * W;
    const h = box.h * H;
    g.fillStyle = 'rgba(0,0,0,0.18)';
    g.fillRect(0, 0, W, Math.max(0, y));
    g.fillRect(0, y + h, W, Math.max(0, H - y - h));
    g.fillRect(0, y, Math.max(0, x), h);
    g.fillRect(x + w, y, Math.max(0, W - x - w), h);
    const lw = boxLine(W);
    g.strokeStyle = '#dc2626';
    g.lineWidth = lw;
    g.strokeRect(x - lw / 2, y - lw / 2, w + lw, h + lw);
  }
  return cv.convertToBlob({ type: 'image/png' });
}

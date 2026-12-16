/* 테라리움 확장 — 실패 기록. 사용자에게 오류 글로 보이지 않는 실패는 여기서 원인 · 값과 함께 console.warn 으로 남긴다.
 * 늘 생기는 것(받는 쪽이 없음 · 닫힌 탭)만 조용히 — 그 밖의 것은 모두 남긴다 */

/** 늘 생기는 실패 — 패널이 닫혀 있음 · content script 가 없는 탭 · 그 사이 닫힌 탭 · 답하지 않는 받는 쪽 */
export const EXPECTED = /Receiving end does not exist|Could not establish connection|No tab with id|message port closed/;

export const errText = (e: unknown): string => (e instanceof Error ? e.message : typeof e === 'string' ? e : (e as { message?: string })?.message ?? String(e));

export function warn(tag: string, ...values: unknown[]): void {
  console.warn(`테라리움: ${tag}`, ...values);
}

/** .catch(quiet('무엇')) — 늘 생기는 실패는 조용히 null, 그 밖의 것은 남기고 null */
export const quiet =
  (tag: string, ctx?: unknown) =>
  (e: unknown): null => {
    const m = errText(e);
    if (!EXPECTED.test(m)) warn(tag, m, ...(ctx === undefined ? [] : [ctx]));
    return null;
  };

/** .catch(logged('무엇', 값)) — 늘 남긴다 */
export const logged =
  <T>(tag: string, fallback: T, ctx?: unknown) =>
  (e: unknown): T => {
    warn(tag, errText(e), ...(ctx === undefined ? [] : [ctx]));
    return fallback;
  };

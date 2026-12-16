/* 크롬 확장 — 링크 내보내기 확인 (브라우저 없이 노드로)
 *
 *   npx tsx tests/ext-export.ts
 *
 * 가짜 Comment 로 문서를 만들고 serializeManna → parseManna 로 되읽어 화면 수 · 그룹 · 쓴 사람(작성자 칸을 채웠을 때 · 비웠을 때) · 버전 · 파일 이름을 본다.
 * 버전은 사용자가 친 그대로(프로그램처럼 저절로 올리지 않는다), 비우면 0.1. */
import assert from 'node:assert/strict';
import { parseManna, referencedShas, serializeManna } from '@core';
import { buildLinkDoc, fileNameFor, linkFileName, versionOr, type LinkComment, type LinkInput } from '../apps/extension/src/export';

const PAGE = 'https://example.com/app/list';
const t = '2026-12-10T00:00:00.000Z';
const c = (id: string, author: string, home?: string): LinkComment => ({
  id, version: 1, body: `본문 ${id}`, author, createdAt: t, updatedAt: t, replies: [], history: [],
  page: PAGE, url: `${PAGE}?q=1`, pageTitle: '목록', ...(home ? { home } : {}),
});

const input = (author?: string): LinkInput => ({
  page: PAGE,
  url: `${PAGE}?q=1`,
  title: '목록 화면',
  comments: [c('a', ''), c('b', '김'), c('c', '', 'g1'), c('d', '이', 'g2'), c('e', '', `page:${PAGE}`), c('f', '', 'nope')],
  groups: [{ id: 'g1', name: '보류' }, { id: 'g2', name: '확인', parent: 'g1' }],
  memos: [{ title: '개요', body: '첫 메모' }, { title: '', body: '둘째' }, { title: '', body: '' }],
  version: 'v0.4.0',
  author,
});

// 완료 — 문서의 done 그대로 (프로그램이 완료로 연다)
{
  const dc = { ...c('z', ''), done: { by: '', at: t } };
  const dd = parseManna(serializeManna(buildLinkDoc({ ...input(), comments: [dc] }, t), new Map(), { js: '', css: '' })).doc;
  assert.deepEqual(dd.screens[0].annotations[0]?.done, { by: '', at: t });
}

// Jira — 이슈 키 · 주소 · 사이트 · 보낸 시각 · 상태만 문서로 (확장의 동기화 표시는 걷는다), 답글의 Jira 댓글 id 는 그대로
{
  const jc = { ...c('j', ''), jira: { key: 'QA-7', url: 'https://example.atlassian.net/browse/QA-7', site: 'https://example.com', sentAt: t, status: '완료', att: ['x'], wantDone: true } as LinkComment['jira'], replies: [{ id: 'r1', author: '김', at: t, body: '댓글', jira: '1001' }] };
  const dj = parseManna(serializeManna(buildLinkDoc({ ...input(), comments: [jc] }, t), new Map(), { js: '', css: '' })).doc;
  const a = dj.screens[0].annotations[0];
  assert.deepEqual(a?.jira, { key: 'QA-7', url: 'https://example.atlassian.net/browse/QA-7', site: 'https://example.com', sentAt: t, status: '완료' });
  assert.equal(a?.replies[0]?.jira, '1001');
}

const roundTrip = (i: LinkInput) => parseManna(serializeManna(buildLinkDoc(i, t), new Map(), { js: '', css: '' })).doc;

// 작성자 채움 — 쓴 사람이 빈 Comment 와 변경 내역에
const d = roundTrip(input(' 박 '));
assert.equal(d.screens.length, 1);
const s = d.screens[0];
assert.equal(s.title, '목록 화면');
assert.equal(s.versions[0].source?.mode, 'site');
assert.equal(s.versions[0].entry, `${PAGE}?q=1`);
assert.equal(d.meta.version, '0.4.0');
assert.equal(d.changelog.at(-1)?.version, '0.4.0');
assert.equal(d.changelog.at(-1)?.author, '박');
assert.deepEqual(d.meta.groups, [{ id: 'g1', name: '보류' }, { id: 'g2', name: '보류 › 확인' }]);
const by = Object.fromEntries(s.annotations.map((a) => [a.id, a]));
assert.deepEqual(s.annotations.map((a) => a.author), ['박', '김', '박', '이', '박', '박']);
assert.deepEqual(s.annotations.map((a) => a.group ?? null), [null, null, 'g1', 'g2', null, null]);
for (const a of s.annotations) {
  assert.equal(a.version, 1);
  for (const k of ['page', 'url', 'pageTitle', 'home']) assert.ok(!(k in a), `${a.id} 에 ${k} 가 남음`);
}
assert.equal(by.c.body, '본문 c');
assert.deepEqual(d.participants.map((p) => p.name).sort(), ['김', '박', '이']);
assert.equal(s.notes, '첫 메모');
assert.equal(s.notesTitle, '개요');
assert.equal(s.moreNotes?.length, 1);
assert.equal(s.moreNotes?.[0].title, '노트 2');
assert.equal(s.moreNotes?.[0].body, '둘째');

// 작성자 비움 — 넣지 않는다, 빈 쓴 사람은 그대로
const n = roundTrip(input());
assert.deepEqual(n.screens[0].annotations.map((a) => a.author), ['', '김', '', '이', '', '']);
assert.equal(n.changelog.at(-1)?.author, '');
assert.deepEqual(n.participants.map((p) => p.name).sort(), ['김', '이']);

// 파일 이름 · 버전 — 친 그대로, 비우면 0.1 (저절로 올리지 않는다)
assert.equal(linkFileName('목록 화면', 'v0.4.0'), '목록 화면_v0.4.0.terr.html');
assert.equal(linkFileName('a/b:c', '0.5.0'), 'a_b_c_v0.5.0.terr.html');
assert.equal(linkFileName('목록', ''), '목록_v0.1.terr.html');
assert.equal(versionOr(null), '0.1');
assert.equal(versionOr('  '), '0.1');
assert.equal(versionOr('v0.9.3'), '0.9.3');
assert.equal(versionOr('1.2'), '1.2');
assert.equal(fileNameFor({ title: ' ', page: PAGE, version: 'v2' }), 'example.com_app_list_v2.terr.html');
assert.equal(fileNameFor({ title: '목록 화면', page: PAGE, version: '' }), '목록 화면_v0.1.terr.html');
{
  const e = roundTrip({ ...input(), version: '' });
  assert.equal(e.meta.version, '0.1');
  assert.equal(e.changelog.at(-1)?.version, '0.1');
}
// 공백뿐인 작성자 — 비운 것과 같다
{
  const w = roundTrip(input('   '));
  assert.deepEqual(w.screens[0].annotations.map((a) => a.author), ['', '김', '', '이', '', '']);
  assert.equal(w.changelog.at(-1)?.author, '');
}

// 본문이 빈 메모(새로 만든 "메모 1" 그대로)는 노트 탭으로 넣지 않는다 — 제목만 있어도
{
  const m = roundTrip({ ...input(), memos: [{ title: '메모 1', body: '' }, { title: '메모 2', body: '  \n ' }] });
  assert.equal(m.screens[0].notes, '');
  assert.equal(m.screens[0].notesTitle, undefined);
  assert.equal(m.screens[0].moreNotes, undefined);
  const k = roundTrip({ ...input(), memos: [{ title: '메모 1', body: '' }, { title: '둘', body: '글' }] });
  assert.equal(k.screens[0].notesTitle, '둘');
  assert.equal(k.screens[0].notes, '글');
  assert.equal(k.screens[0].moreNotes, undefined);
}
// 빈 사이트 — Comment · 메모 · 그룹 없이도 문서 한 장
{
  const e = roundTrip({ ...input(), comments: [], memos: [], groups: [] });
  assert.equal(e.screens.length, 1);
  assert.equal(e.screens[0].annotations.length, 0);
  assert.equal(e.meta.groups, undefined);
}

// 답글로 옮겨 넣은 Comment — 답글의 제목 · 그림 · 영상 · 옮겨 온 이슈가 문서에 그대로, 저장되지 않은 자리({ error })는 빼고, 담을 블롭에 든다
{
  const S = (ch: string) => ch.repeat(64);
  const rc = {
    ...c('t', ''),
    replies: [
      { id: 'r0', author: '김', at: t, body: '글만' },
      {
        id: 'r1', author: '이', at: t, body: '옮긴 본문', title: '옮긴 제목',
        shot: { sha: S('a'), w: 800, h: 500, box: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 } },
        clips: [{ id: 'k', sha: S('b'), type: 'video/webm', ms: 1000, w: 10, h: 10, author: '', at: t }, { error: '녹화 실패' } as never],
        images: [{ sha: S('c'), type: 'image/png', w: 1, h: 1, name: '그림.png' }],
        from: { id: 'old', jira: { key: 'QA-9', url: 'https://example.atlassian.net/browse/QA-9' } },
      },
      { id: 'r2', author: '박', at: t, body: '깨진 자리만', shot: { error: '찍기 거절' } as never, images: [{ error: 'x' } as never] },
    ],
  } as LinkComment;
  const doc = buildLinkDoc({ ...input(), comments: [rc, { ...c('m', ''), moved: { to: 't', reply: 'r1', at: t } } as LinkComment] }, t);
  const [r0, r1, r2] = doc.screens[0].annotations[0]!.replies;
  assert.deepEqual(r0, { id: 'r0', author: '김', at: t, body: '글만' });
  assert.equal(r1?.title, '옮긴 제목');
  assert.deepEqual(r1?.clips?.map((x) => x.sha), [S('b')]);
  assert.deepEqual(r1?.from, { id: 'old', jira: { key: 'QA-9', url: 'https://example.atlassian.net/browse/QA-9' } });
  assert.equal(r2?.shot, undefined);
  assert.equal(r2?.images, undefined);
  assert.equal((doc.screens[0].annotations[1] as unknown as { moved?: unknown }).moved, undefined);
  assert.deepEqual(referencedShas(doc), new Set([S('a'), S('b'), S('c')]));
  const blobs = new Map([S('a'), S('b'), S('c')].map((x) => [x, { enc: 'b64' as const, data: 'AAAA' }]));
  const back = parseManna(serializeManna(doc, blobs, { js: '', css: '' }));
  assert.deepEqual(back.doc.screens[0].annotations[0]!.replies[1], r1);
  assert.equal(back.blobs.size, 3);
}

console.log('ext-export: 통과');

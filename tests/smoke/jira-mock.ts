/* 스모크용 가짜 Jira — 크롬 확장 Jira 연동(apps/extension/src/jira.ts)이 쓰는 REST 만
 *
 *   mode 'cloud' — REST v3 · 설명/댓글은 ADF · /search/jql · 이슈 유형에 hierarchyLevel (상위 = 워크스트림)
 *   mode 'dc'    — REST v2 · 설명/댓글은 글 · /search · 상위 이슈 없음
 *
 * 로그인 — GET /login 이 쿠키(mocksession)를 굽는다. 쿠키나 Authorization(Basic hong@example.com:tok · Bearer pat) 없이 /rest 는 401.
 * 쓰기(POST · PUT)에 Origin: chrome-extension://… 이 오면 403 "XSRF check failed" (진짜 Jira 처럼). X-Atlassian-Token: no-check 없는 첨부도 403.
 * 시험이 상태를 보고 바꾸는 곳 — GET /__mock/state · POST /__mock/set { status?: {key, name}, comment?: {key, author, body}, remove?: key, rejectParent?: bool, maxAttach?: n,
 *   denySummary?: 글 (그 글이 든 제목의 이슈 만들기는 403), createDelay?: ms (이슈 만들기를 늦춘다),
 *   실패 · 경합 — attachStatus?: HTTP (첨부를 그 코드로 거절, 0 = 받음), attachDelay?: ms, attach401After?: n (첨부 n 개를 받은 뒤부터 401, -1 = 끔),
 *   noDone?: bool (완료 분류 전환이 없다), transitionStatus?: HTTP (전환 POST 를 거절 — 전환 화면에 필요한 칸), commentStatus?: HTTP (댓글 POST 거절), commentDelay?: ms,
 *   anon404?: bool (로그인 없이 이슈 GET 은 404 · 찾기는 400 — 진짜 Jira 처럼 "없거나 볼 권한이 없습니다"), rejectLabels?: bool (라벨이 든 이슈 만들기는 400),
 *   html200?: bool (SSO 프록시 — /rest 가 200 HTML 로그인 화면), searchDelay?: ms (찾기 결과를 만든 뒤 늦게 보낸다 — 그 사이 바뀐 것은 안 들어간다) }
 * 찾기는 maxResults(기본 50, 100까지)만큼만 돌려준다. 없는 키가 섞이면 400 — 없는 키마다 한 줄
 *
 * 댓글 — REST v2 댓글(본문은 위키 문법 글)은 Cloud 에서도 받는다(진짜 Jira Cloud 처럼). 댓글마다 어느 판(v)으로 넣었는지 남긴다.
 * 지우기 — DELETE /issue/{key}/comment/{id} · DELETE /attachment/{id} (첨부마다 id) — 시험이 지운 것을 log 로 본다 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

export interface MockIssue {
  key: string;
  project: string;
  type: string;
  summary: string;
  description: unknown;
  labels?: string[];
  parent?: string;
  status: string;
  attachments: { id?: string; name: string; size: number; type: string }[];
  comments: { id: string; author: string; created: string; body: unknown; v?: string }[];
}
export interface MockJira {
  url: string;
  server: Server;
  issues: Map<string, MockIssue>;
  log: { method: string; path: string; origin?: string; auth: 'cookie' | 'token' | 'none' }[];
  flags: { rejectParent: boolean; maxAttach: number; denySummary: string; createDelay: number; attachStatus: number; attachDelay: number; attach401After: number; noDone: boolean; transitionStatus: number; commentStatus: number; commentDelay: number; anon404: boolean; rejectLabels: boolean; html200: boolean; searchDelay: number };
  close(): Promise<void>;
}

const STATUS: Record<string, { name: string; statusCategory: { key: string; name: string } }> = {
  '해야 할 일': { name: '해야 할 일', statusCategory: { key: 'new', name: 'To Do' } },
  '진행 중': { name: '진행 중', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
  완료: { name: '완료', statusCategory: { key: 'done', name: 'Done' } },
};
const TRANSITIONS = [
  { id: '11', name: '해야 할 일', to: STATUS['해야 할 일'] },
  { id: '21', name: '진행 중', to: STATUS['진행 중'] },
  { id: '31', name: '완료', to: STATUS['완료'] },
];

export function startMockJira(mode: 'cloud' | 'dc', opts: { port?: number; host?: string } = {}): Promise<MockJira> {
  const issues = new Map<string, MockIssue>();
  const log: MockJira['log'] = [];
  const flags = { rejectParent: false, maxAttach: 5 * 1024 * 1024, denySummary: '', createDelay: 0, attachStatus: 0, attachDelay: 0, attach401After: -1, noDone: false, transitionStatus: 0, commentStatus: 0, commentDelay: 0, anon404: false, rejectLabels: false, html200: false, searchDelay: 0 };
  let attachTaken = 0;
  const later = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
  let seq = 100;
  let cseq = 1000;
  let aseq = 5000;
  const v = mode === 'cloud' ? '3' : '2';
  const projects = [
    { id: '10000', key: 'QA', name: 'QA 프로젝트', labels: true },
    { id: '10001', key: 'NOL', name: '라벨 없는 프로젝트', labels: false },
  ];
  const types: { id: string; name: string; subtask: boolean; hierarchyLevel?: number }[] = mode === 'cloud'
    ? [
        { id: '10010', name: '버그', subtask: false, hierarchyLevel: 0 },
        { id: '10011', name: '작업', subtask: false, hierarchyLevel: 0 },
        { id: '10012', name: '워크스트림', subtask: false, hierarchyLevel: 1 },
        { id: '10013', name: '하위 작업', subtask: true, hierarchyLevel: -1 },
      ]
    : [
        { id: '1', name: '버그', subtask: false },
        { id: '3', name: '작업', subtask: false },
        { id: '5', name: '하위 작업', subtask: true },
      ];
  let base = '';

  const send = (res: ServerResponse, code: number, body?: unknown) => {
    res.writeHead(code, body === undefined ? {} : { 'content-type': 'application/json;charset=UTF-8' });
    res.end(body === undefined ? '' : JSON.stringify(body));
  };
  const read = (req: IncomingMessage) =>
    new Promise<Buffer>((ok) => {
      const parts: Buffer[] = [];
      req.on('data', (c: Buffer) => parts.push(c));
      req.on('end', () => ok(Buffer.concat(parts)));
    });
  const authOf = (req: IncomingMessage): 'cookie' | 'token' | 'none' => {
    const a = req.headers.authorization ?? '';
    if (a === `Basic ${Buffer.from('hong@example.com:tok').toString('base64')}` || a === 'Bearer pat') return 'token';
    if (/(^|;\s*)mocksession=1/.test(req.headers.cookie ?? '')) return 'cookie';
    return 'none';
  };
  const issueJson = (i: MockIssue, fields?: string) => {
    const f: Record<string, unknown> = {};
    const want = (n: string) => !fields || fields.split(',').includes(n);
    if (want('status')) f.status = STATUS[i.status];
    if (want('summary')) f.summary = i.summary;
    if (want('comment')) f.comment = { comments: i.comments.map((c) => ({ id: c.id, author: { displayName: c.author }, created: c.created, body: c.body })), total: i.comments.length };
    if (want('labels')) f.labels = i.labels ?? [];
    if (want('description')) f.description = i.description;
    return { id: i.key, key: i.key, self: `${base}/rest/api/${v}/issue/${i.key}`, fields: f };
  };

  const server = createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    const path = u.pathname;
    const method = req.method ?? 'GET';
    const origin = req.headers.origin as string | undefined;
    const auth = authOf(req);
    if (!path.startsWith('/__mock') && !path.startsWith('/favicon')) log.push({ method, path: path + u.search, origin, auth });

    // 시험용
    if (path === '/__mock/state') return send(res, 200, { issues: [...issues.values()], log, flags });
    if (path === '/__mock/set' && method === 'POST') {
      const b = JSON.parse((await read(req)).toString('utf8') || '{}');
      if (b.status) issues.get(b.status.key)!.status = b.status.name;
      if (b.comment) issues.get(b.comment.key)!.comments.push({ id: String(++cseq), author: b.comment.author, created: new Date().toISOString(), body: mode === 'cloud' ? { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: b.comment.body }] }] } : b.comment.body });
      if (b.remove) issues.delete(b.remove);
      if (typeof b.rejectParent === 'boolean') flags.rejectParent = b.rejectParent;
      if (typeof b.maxAttach === 'number') flags.maxAttach = b.maxAttach;
      if (typeof b.denySummary === 'string') flags.denySummary = b.denySummary;
      if (typeof b.createDelay === 'number') flags.createDelay = b.createDelay;
      for (const k of ['attachStatus', 'attachDelay', 'attach401After', 'transitionStatus', 'commentStatus', 'commentDelay', 'searchDelay'] as const) if (typeof b[k] === 'number') flags[k] = b[k];
      for (const k of ['noDone', 'anon404', 'rejectLabels', 'html200'] as const) if (typeof b[k] === 'boolean') flags[k] = b[k];
      if (typeof b.attach401After === 'number') attachTaken = 0;
      if (Array.isArray(b.statuses)) for (const x of b.statuses as { key: string; name: string }[]) issues.get(x.key)!.status = x.name;
      if (Array.isArray(b.removeAll)) for (const k of b.removeAll as string[]) issues.delete(k);
      return send(res, 200, { ok: true });
    }
    if (path === '/login') {
      res.writeHead(200, { 'set-cookie': 'mocksession=1; Path=/; SameSite=Lax', 'content-type': 'text/html; charset=utf-8' });
      return res.end('<!doctype html><title>가짜 Jira</title><p>로그인됨');
    }
    if (path === '/logout') {
      res.writeHead(200, { 'set-cookie': 'mocksession=; Path=/; Max-Age=0', 'content-type': 'text/html; charset=utf-8' });
      return res.end('<!doctype html><p>로그아웃됨');
    }
    if (path.startsWith('/browse/')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><title>${path.slice(8)}</title><h1>${path.slice(8)}</h1>`);
    }
    if (flags.html200 && path.startsWith('/rest/')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end('<!doctype html><title>SSO 로그인</title><form action="/sso"><input name="id"></form>');
    }
    if (path === '/rest/api/2/serverInfo') return send(res, 200, { baseUrl: base, version: mode === 'cloud' ? '1001.0.0' : '9.12.0', deploymentType: mode === 'cloud' ? 'Cloud' : 'Server' });
    const m = /^\/rest\/api\/(2|3)(\/.*)$/.exec(path);
    if (!m) return send(res, 404, { errorMessages: ['없는 주소'] });
    const rest = m[2];
    // Cloud 도 v2 댓글(위키 문법 글)은 받는다
    if (m[1] !== v && !(m[1] === '2' && (rest === '/myself' || /^\/issue\/[^/]+\/comment(\/|$)/.test(rest)))) return send(res, 404, { errorMessages: [`이 가짜 Jira 는 REST v${v} 만`] });
    if (auth === 'none' && flags.anon404 && method === 'GET' && !rest.startsWith('/myself')) {
      // 로그인하지 않은 사람에게 Jira 는 "없다" 고 한다 — 이슈는 404, 찾기는 키마다 400
      if (/^\/issue\/[^/]+/.test(rest)) return send(res, 404, { errorMessages: ['Issue does not exist or you do not have permission to see it.'] });
      if (rest === '/search' || rest === '/search/jql') {
        const keys = (/key in \(([^)]*)\)/.exec(u.searchParams.get('jql') ?? '')?.[1] ?? '').split(',').map((k) => k.trim()).filter(Boolean);
        return send(res, 400, { errorMessages: keys.map((k) => `The issue key '${k}' for field 'key' is invalid.`) });
      }
    }
    if (auth === 'none') return send(res, 401, { errorMessages: ['You are not authenticated. Authentication required to perform this operation.'] });
    if (method !== 'GET' && origin && /^chrome-extension:/.test(origin)) {
      res.writeHead(403, { 'content-type': 'text/plain' });
      return res.end('XSRF check failed');
    }

    if (rest === '/myself') return send(res, 200, { displayName: '홍길동', accountId: 'u-1', name: 'hong', emailAddress: 'hong@example.com' });
    if (rest === '/project/search' && mode === 'cloud') return send(res, 200, { values: projects.map(({ labels: _l, ...p }) => p), isLast: true, total: projects.length });
    if (rest === '/project' && mode === 'dc') return send(res, 200, projects.map(({ labels: _l, ...p }) => p));
    let x = /^\/project\/([^/]+)$/.exec(rest);
    if (x) {
      const p = projects.find((q) => q.key === decodeURIComponent(x![1]));
      return p ? send(res, 200, { id: p.id, key: p.key, name: p.name, issueTypes: types }) : send(res, 404, { errorMessages: ['No project could be found'] });
    }
    x = /^\/issue\/createmeta\/([^/]+)\/issuetypes(?:\/([^/]+))?$/.exec(rest);
    if (x) {
      const p = projects.find((q) => q.key === decodeURIComponent(x![1]));
      if (!p) return send(res, 404, { errorMessages: ['No project could be found'] });
      if (!x[2]) return send(res, 200, mode === 'cloud' ? { issueTypes: types, maxResults: 50, startAt: 0, total: types.length } : { values: types, maxResults: 50, startAt: 0, total: types.length, isLast: true });
      const fields = [{ fieldId: 'summary', name: '요약', required: true }, { fieldId: 'description', name: '설명', required: false }, ...(p.labels ? [{ fieldId: 'labels', name: '레이블', required: false }] : [])];
      return send(res, 200, mode === 'cloud' ? { fields, maxResults: 50, startAt: 0, total: fields.length } : { values: fields, maxResults: 50, startAt: 0, total: fields.length, isLast: true });
    }
    if (rest === '/issue' && method === 'POST') {
      const b = JSON.parse((await read(req)).toString('utf8'));
      const f = b.fields ?? {};
      if (flags.createDelay) await new Promise((ok) => setTimeout(ok, flags.createDelay));
      if (flags.denySummary && String(f.summary ?? '').includes(flags.denySummary)) return send(res, 403, { errorMessages: ['You do not have permission to create issues in this project.'] });
      const p = projects.find((q) => q.key === f.project?.key);
      const errors: Record<string, string> = {};
      if (!p) errors.project = '프로젝트가 없습니다';
      const t = types.find((q) => q.id === f.issuetype?.id);
      if (!t) errors.issuetype = '이슈 유형이 없습니다';
      if (!f.summary) errors.summary = '요약이 필요합니다';
      if (f.summary?.length > 255) errors.summary = '요약은 255자까지';
      if (mode === 'cloud' && f.description && typeof f.description !== 'object') errors.description = 'Operation value must be an Atlassian Document';
      if (mode === 'dc' && f.description && typeof f.description !== 'string') errors.description = 'Operation value must be a string';
      if (f.labels && flags.rejectLabels) errors.labels = "Field 'labels' cannot be set. It is not on the appropriate screen, or unknown.";
      if (f.labels && p && !p.labels) errors.labels = "Field 'labels' cannot be set. It is not on the appropriate screen, or unknown.";
      if (f.labels && f.labels.some((l: string) => /\s/.test(l))) errors.labels = '라벨에 빈칸';
      if (f.parent) {
        const par = issues.get(f.parent.key);
        if (mode !== 'cloud' || flags.rejectParent || !par) errors.parent = 'Parent issue could not be set';
        else if (types.find((q) => q.id === par.type)?.hierarchyLevel !== 1) errors.parent = 'The parent issue must be an epic-level issue';
      }
      if (Object.keys(errors).length) return send(res, 400, { errorMessages: [], errors });
      const key = `${p!.key}-${++seq}`;
      issues.set(key, { key, project: p!.key, type: t!.id, summary: f.summary, description: f.description, ...(f.labels ? { labels: f.labels } : {}), ...(f.parent ? { parent: f.parent.key } : {}), status: '해야 할 일', attachments: [], comments: [] });
      return send(res, 201, { id: String(seq), key, self: `${base}/rest/api/${v}/issue/${key}` });
    }
    x = /^\/issue\/([^/]+)\/comment\/([^/]+)$/.exec(rest);
    if (x && method === 'DELETE') {
      const i = issues.get(decodeURIComponent(x[1]));
      const k = i ? i.comments.findIndex((c) => c.id === decodeURIComponent(x![2])) : -1;
      if (!i || k < 0) return send(res, 404, { errorMessages: ['Comment not found'] });
      i.comments.splice(k, 1);
      return send(res, 204);
    }
    x = /^\/attachment\/([^/]+)$/.exec(rest);
    if (x && method === 'DELETE') {
      for (const i of issues.values()) {
        const k = i.attachments.findIndex((a) => a.id === decodeURIComponent(x![1]));
        if (k >= 0) {
          i.attachments.splice(k, 1);
          return send(res, 204);
        }
      }
      return send(res, 404, { errorMessages: ['Attachment not found'] });
    }
    x = /^\/issue\/([^/]+)(\/[a-z]+)?$/.exec(rest);
    if (x) {
      const i = issues.get(decodeURIComponent(x[1]));
      if (!i) return send(res, 404, { errorMessages: ['Issue does not exist or you do not have permission to see it.'] });
      const sub = x[2] ?? '';
      if (!sub && method === 'GET') return send(res, 200, issueJson(i, u.searchParams.get('fields') ?? undefined));
      if (!sub && method === 'PUT') {
        const b = JSON.parse((await read(req)).toString('utf8'));
        if (b.fields?.summary) i.summary = b.fields.summary;
        if (b.fields?.description !== undefined) i.description = b.fields.description;
        return send(res, 204);
      }
      if (sub === '/attachments' && method === 'POST') {
        if (req.headers['x-atlassian-token'] !== 'no-check') {
          res.writeHead(403, { 'content-type': 'text/plain' });
          return res.end('XSRF check failed');
        }
        const raw = await read(req);
        if (flags.attachDelay) await later(flags.attachDelay);
        if (flags.attach401After >= 0 && attachTaken >= flags.attach401After) return send(res, 401, { errorMessages: ['You are not authenticated.'] });
        if (flags.attachStatus) return send(res, flags.attachStatus, { errorMessages: [`첨부 거절 (${flags.attachStatus})`] });
        const ct = req.headers['content-type'] ?? '';
        const boundary = /boundary=(.+)$/.exec(ct)?.[1];
        if (!boundary) return send(res, 400, { errorMessages: ['multipart 가 아님'] });
        const s = raw.toString('latin1');
        const out: MockIssue['attachments'] = [];
        for (const part of s.split(`--${boundary}`)) {
          const fn = /filename="([^"]*)"/.exec(part);
          if (!fn) continue;
          const at = part.indexOf('\r\n\r\n');
          const size = part.length - at - 4 - 2;
          const type = /Content-Type: ([^\r\n]+)/i.exec(part)?.[1] ?? '';
          out.push({ id: String(++aseq), name: Buffer.from(fn[1], 'latin1').toString('utf8'), size, type });
        }
        if (out.some((a) => a.size > flags.maxAttach)) return send(res, 413, { errorMessages: ['The file is too large'] });
        i.attachments.push(...out);
        attachTaken += out.length;
        return send(res, 200, out.map((a) => ({ id: a.id, filename: a.name, size: a.size, mimeType: a.type })));
      }
      if (sub === '/transitions' && method === 'GET') return send(res, 200, { transitions: TRANSITIONS.filter((t) => t.to.name !== i.status && !(flags.noDone && t.to.statusCategory.key === 'done')) });
      if (sub === '/transitions' && method === 'POST') {
        const b = JSON.parse((await read(req)).toString('utf8'));
        if (flags.transitionStatus) return send(res, flags.transitionStatus, { errorMessages: [], errors: { resolution: 'Resolution is required.' } });
        const t = TRANSITIONS.find((q) => q.id === b.transition?.id);
        if (!t) return send(res, 400, { errorMessages: ['전환이 없습니다'] });
        i.status = t.to.name;
        return send(res, 204);
      }
      if (sub === '/comment' && method === 'POST') {
        const b = JSON.parse((await read(req)).toString('utf8'));
        if (flags.commentDelay) await later(flags.commentDelay);
        if (flags.commentStatus) return send(res, flags.commentStatus, { errorMessages: ['Comment body is invalid.'] });
        // v3 는 ADF, v2 는 글(위키 문법) — Cloud · 데이터 센터 모두
        if (m[1] === '3' && typeof b.body !== 'object') return send(res, 400, { errorMessages: ['Comment body must be ADF'] });
        if (m[1] === '2' && typeof b.body !== 'string') return send(res, 400, { errorMessages: ['Comment body must be a string'] });
        const c = { id: String(++cseq), author: '홍길동', created: new Date().toISOString(), body: b.body, v: m[1] };
        i.comments.push(c);
        return send(res, 201, { id: c.id, body: c.body, created: c.created });
      }
    }
    if ((rest === '/search/jql' && mode === 'cloud') || (rest === '/search' && mode === 'dc')) {
      const jql = u.searchParams.get('jql') ?? '';
      const keys = (/key in \(([^)]*)\)/.exec(jql)?.[1] ?? '').split(',').map((k) => k.trim()).filter(Boolean);
      const missing = keys.filter((k) => !issues.has(k));
      if (missing.length) return send(res, 400, { errorMessages: missing.map((k) => `The issue key '${k}' for field 'key' is invalid.`) });
      const max = Math.min(100, Number(u.searchParams.get('maxResults') ?? 50) || 50);
      const page = keys.slice(0, max);
      // 지금 모습으로 만들어 두고 늦게 보낸다 — 그 사이 바뀐 것은 들어가지 않는다 (동기화 경합 시험)
      const body = { issues: page.map((k) => issueJson(issues.get(k)!, u.searchParams.get('fields') ?? undefined)), ...(mode === 'dc' ? { total: keys.length, maxResults: max } : { isLast: page.length === keys.length }) };
      if (flags.searchDelay) await later(flags.searchDelay);
      return send(res, 200, JSON.parse(JSON.stringify(body)));
    }
    return send(res, 404, { errorMessages: [`가짜 Jira 에 없는 것: ${method} ${rest}`] });
  });
  return new Promise((ok) =>
    server.listen(opts.port ?? 0, opts.host ?? '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      base = `http://localhost:${port}`;
      ok({ url: base, server, issues, log, flags, close: () => new Promise<void>((r) => server.close(() => r())) });
    }),
  );
}

/* Manna 문서 데이터 — docs/ARCHITECTURE.md §3.2, §6.1 */

export const FORMAT = 'manna/1';

/** 블롭 인코딩. gz64 = gzip 후 base64, b64 = base64 그대로(이미 압축된 woff2·png 등) */
export type BlobEnc = 'gz64' | 'b64';

export interface EncodedBlob {
  enc: BlobEnc;
  data: string;
}

/** sha → 인코딩된 블롭. 문서 저장 시 그대로 다시 쓴다 */
export type BlobStore = Map<string, EncodedBlob>;

export interface FileEntry {
  sha: string;
  size: number;
  type: string;
}

export interface ExternalEntry {
  url: string;
  sha?: string;
  type?: string;
  size?: number;
  excluded?: boolean;
  /** 다른 외부 리소스(CSS)가 끌고 온 것이면 그 URL. 부모를 빼면 같이 빠진다 */
  via?: string;
  /** 원래 리소스를 다른 것으로 바꿔 담았을 때의 설명 (예: Pretendard dynamic-subset → 단일 woff2) */
  note?: string;
  /** 내려받지 못했을 때의 사유 */
  error?: string;
}

export interface Viewport {
  w: number;
  h: number;
  fit: 'contain' | 'width';
}

export interface ScreenVersion {
  v: number;
  label?: string;
  createdAt: string;
  /** 시작 파일. 패키지 경로('index.html') 또는 URL 스냅샷이면 원래 페이지 URL */
  entry: string;
  /** URL 로 담은 화면이면 어떻게 담았는지 */
  /** site: URL 화면(편집기에서는 실시간, 보낸 파일에는 사본) · image: 그림 화면(영역 박스만) · live·static: 예전 담기 방식 */
  source?: { url: string; mode: 'site' | 'image' | 'live' | 'static'; at: string };
  viewport: Viewport;
  files: Record<string, FileEntry>;
  external: ExternalEntry[];
}

export interface Screen {
  id: string;
  title: string;
  /** 자유 노트의 첫 탭 — 마크다운. README 를 가져오면 한 번 복사된 뒤로는 문서의 텍스트다 */
  notes: string;
  /** 첫 탭의 제목 (없으면 "개요") */
  notesTitle?: string;
  /** 자유 노트의 나머지 탭 — 화면의 어느 자리에도 묶이지 않는 글 */
  moreNotes?: NoteTab[];
  /** 핀 — 화면 좌표에 박아 넣은 표시 (요소와 무관하게 늘 그 자리) */
  pins?: Pin[];
  versions: ScreenVersion[];
  annotations: Annotation[];
}

export interface Pin {
  id: string;
  /** 어느 화면 버전 위의 핀인가 */
  version: number;
  /** 화면 뷰포트 좌표 (px). 핀 끝이 가리키는 점 */
  x: number;
  y: number;
  /** pin = 지도 핀, nav = 길 안내 화살표 */
  shape: 'pin' | 'nav';
  name?: string;
  /** 단 페이지 (여러 페이지 화면 · URL 화면). 없으면 시작 페이지 */
  page?: string;
  author: string;
  at: string;
}

export interface NoteTab {
  id: string;
  title: string;
  body: string;
}

export interface Fingerprint {
  id?: string;
  selector: string;
  tag: string;
  classes: string[];
  text?: string;
  /** 안쪽 글 전체의 앞부분(text 와 다를 때만) — 같은 자리에 다른 내용이 그려졌는지 가른다 */
  inner?: string;
  attrs: Record<string, string>;
  ancestry: string[];
  /** 화면 안 iframe(같은 출처) 속 요소 — 엔트리 문서부터 그 요소를 품은 문서까지 거치는 iframe 들의 지문 */
  frames?: Fingerprint[];
}

export interface Region {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Anchor {
  fp: Fingerprint;
  /** 요소 박스 기준 0~1 상대 영역. 없으면 요소 전체 */
  region?: Region;
  /** 달 때 선택되어 있던 탭·토글 레이블 (예: ['FAB', 'LIVE']) */
  trail: string[];
  /** 계산된 스타일 (개발자용) */
  props?: Record<string, string>;
  /** 화면을 연 뒤 달기 전까지의 클릭 — 다른 화면 상태에 있는 대상으로 돌아갈 때 다시 누른다 */
  path?: Step[];
  /** 단 페이지 — 폴더 화면은 패키지 경로('detail.html'), URL 화면은 주소. 없으면 시작 페이지 */
  page?: string;
  /** 대상 요소의 실제 HTML 조각 — 사람 · AI 가 코드에서 그 자리를 집을 수 있게 (길면 여는 태그 + 글자 일부) */
  html?: string;
}

/** 화면 위 클릭 한 번 — 요소 지문과 요소 안의 상대 위치(0~1). 캔버스 위 클릭도 다시 낼 수 있다 */
export interface Step {
  fp: Fingerprint;
  x: number;
  y: number;
}

/** Comment 를 달던 순간의 스테이지 그림 (JPEG). box 는 그림 안의 대상 위치(0~1) */
export interface Shot {
  sha: string;
  w: number;
  h: number;
  box?: Region;
}

/** 녹화한 움직임 클립 (webm) */
export interface Clip {
  id: string;
  sha: string;
  type: string;
  ms: number;
  w: number;
  h: number;
  author: string;
  at: string;
}

/** Comment 에 붙인 그림 파일 (파일 고르기 · 붙여넣기 · 끌어 놓기). sha 의 블롭이 그 파일 그대로다 */
export interface ImageRef {
  sha: string;
  /** MIME (image/png 등) */
  type: string;
  w: number;
  h: number;
  /** 원래 파일 이름 */
  name?: string;
}

export interface Reply {
  id: string;
  author: string;
  at: string;
  /** 마크다운 */
  body: string;
  /** Jira 댓글 id — 크롬 확장이 이 답글을 Jira 댓글로 올렸거나 Jira 댓글을 답글로 가져왔을 때. 같은 댓글을 두 번 넣지 않는다 */
  jira?: string;
  /* 아래는 다른 Comment 를 답글로 옮겨 넣었을 때(크롬 확장의 "답글로 넣기") — 없어도 된다. 예전 답글에는 없다 */
  /** 옮긴 Comment 의 제목 */
  title?: string;
  /** 옮긴 Comment 의 달 때 찍은 화면 — Annotation.shot 과 같다 */
  shot?: Shot;
  /** 옮긴 Comment 의 녹화 클립 — Annotation.clips 와 같다 */
  clips?: Clip[];
  /** 옮긴 Comment 의 붙인 그림 — Annotation.images 와 같다 */
  images?: ImageRef[];
  /** 옮겨 온 Comment — 그 id 와, 그것을 Jira 로 보냈었다면 그 이슈 */
  from?: { id: string; jira?: { key: string; url: string } };
}

/** 이 Comment 로 만든 Jira 이슈 (크롬 확장의 Jira 연동). 없어도 된다 — 문서는 키 · 주소만 보인다 */
export interface JiraLink {
  key: string;
  url: string;
  /** 보낸 사이트(origin) */
  site: string;
  sentAt: string;
  /** 마지막으로 본 Jira 상태 이름 (예: 해야 할 일 · 완료) */
  status?: string;
}

export interface Change {
  at: string;
  by: string;
  field: string;
  from: unknown;
  to: unknown;
}

export interface Annotation {
  id: string;
  /** 번호는 따로 두지 않는다 — 화면 버전 안에서의 순서가 곧 번호다 (끌어서 바꾼다) */
  version: number;
  /** 없으면 화면 전체에 단 Comment (녹화 클립 등) */
  anchor?: Anchor;
  /** 'capture' — 영역을 찍어 둔 Comment. 실시간 화면에는 마커를 붙이지 않고, 열면 찍어 둔 그림(과 클립)을 보인다 */
  kind?: 'capture';
  /** 제목 — 없어도 된다. 카드와 화면의 마커 옆에 보인다 */
  title?: string;
  /** 담당 — 없어도 된다. "쓴 사람 → 담당" 으로 보인다 */
  assignee?: string;
  /** 완료 — 지우지 않고 숨긴다. "완료 보기" 로 다시 본다. 번호는 그대로 */
  done?: { by: string; at: string };
  /** 그룹 — meta.groups 의 id. 없으면 그룹 없음 */
  group?: string;
  /** 마크다운. 할 일은 - [ ] 체크박스로 */
  body: string;
  clips?: Clip[];
  /** 붙인 그림 — 본문 아래에 차례대로 보인다 */
  images?: ImageRef[];
  /** 달 때의 화면 전체 — 나중에 이 Comment 를 열면 이 그림과 박스가 보인다 */
  shot?: Shot;
  /** 크롬 확장에서 Jira 로 보낸 이슈 — 없으면 보내지 않은 것 */
  jira?: JiraLink;
  author: string;
  createdAt: string;
  updatedAt: string;
  replies: Reply[];
  history: Change[];
}

/** 연결의 한쪽 끝 — Comment, 화면 위 영역(Comment 없이 화면 좌표 박스), 화면 전체 */
export type LinkEnd =
  | { kind: 'comment'; screen: string; ann: string }
  /** box = 화면 뷰포트 px [x, y, w, h]. 핀처럼 그 버전 · 그 페이지의 그 자리에 박힌다 */
  | { kind: 'area'; screen: string; version: number; page?: string; box: [number, number, number, number]; name?: string }
  | { kind: 'screen'; screen: string };

/** 연결 — 두 끝을 잇는다. 어느 끝에서든 눌러 반대쪽으로 간다 (기획안 화면 ↔ 실제 제품 화면) */
export interface Connection {
  id: string;
  a: LinkEnd;
  b: LinkEnd;
  author: string;
  at: string;
}

export const MARKER_COLORS = ['auto', 'brand', 'black', 'white', 'blue', 'amber', 'red'] as const;
export type MarkerColor = (typeof MARKER_COLORS)[number];

/** Comment 그룹 (예: holding) — 사용자가 이름을 짓는다. 접어 두면 패널에서 카드를 숨긴다 */
export interface CommentGroup {
  id: string;
  name: string;
  collapsed?: boolean;
}

export interface Participant {
  name: string;
  role?: string;
}

export interface MannaDoc {
  format: typeof FORMAT;
  id: string;
  meta: {
    title: string;
    project?: string;
    version: string;
    createdAt: string;
    updatedAt: string;
    /** 마커 색. 기본 auto — 마커 아래 배경 밝기에 따라 어둡게/밝게 */
    marker?: MarkerColor;
    /** 작성자가 정한 탭 배치 — 열린 탭의 순서와 숨긴 화면. 받는 사람이 처음 열면 이대로 보인다 */
    tabs?: { open: string[]; hidden: string[] };
    /** Comment 그룹 — 문서 전체에 한 벌(화면마다 같은 그룹을 쓴다). 배열 순서가 패널에 보이는 순서 */
    groups?: CommentGroup[];
  };
  changelog: { version: string; date: string; author: string; note: string }[];
  participants: Participant[];
  screens: Screen[];
  /** 연결 — 탭과 상관없이 Comment · 영역 · 화면을 서로 잇는다 */
  connections?: Connection[];
  /** 수신자가 저장한 회신본이면 누가 언제 저장했는지 */
  origin?: { by: string; at: string; baseUpdatedAt: string };
}

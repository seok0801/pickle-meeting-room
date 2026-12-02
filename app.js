/* 피클 합동 회의실 — app.js
   단일 페이지 앱: 출석 보드, 안건/할 일, 말풍선 채팅방(실시간).
   저장: localStorage → (선택) Firebase Realtime Database 실시간 동기화. */
(function () {
  'use strict';

  var KEY_HEAD = 'pickle-meeting-room/v2';
  var MAX_TL = 60;
  var MAX_CHAT_TEXT = 8000;        // 한 메시지 글자 수 상한 (RTDB 규칙과 같은 8000자)
  var MAX_IMAGE_CHARS = 400000;    // 말풍선 사진(data URL) 상한 — RTDB 규칙과 맞춤
  var MAX_REPLY_SNIPPET = 80;      // 답장 인용(replyTo.text) 1줄 미리보기 글자 수 상한
  var MIN_KEY_LEN = 20;   // RTDB 규칙과 같은 초대 키 최소 길이

  // 무료 Firebase Realtime Database(Spark 플랜 · 싱가포르 리전) — 주소만 미리 넣어 둡니다.
  // 데이터는 rooms/<방 ID>/<초대 키> 경로에만 있고, 초대 키를 모르면 읽지도 쓰지도 못합니다.
  var RTDB_URL = 'https://pickle-meeting-room-rtdb-default-rtdb.asia-southeast1.firebasedatabase.app';

  // 초대 전용: 기본 주소로 들어오면 회의실 대신 잠금 화면을 띄우고,
  // ?room=<방 ID>&key=<초대 키> 초대 링크로만 입장합니다.
  function sanitizeRoom(v) {
    // 붙여넣은 링크가 통째로 남아 있어도(…&key=…) 방 ID 부분만 쓰도록 & · # 앞에서 자릅니다.
    return String(v || '').split('&')[0].split('#')[0].replace(/[^\w\-가-힣]/g, '').slice(0, 40);
  }
  function sanitizeKey(v) {
    return String(v || '').replace(/[^\w\-]/g, '').slice(0, 64);
  }

  function readParam(name) {
    var m = new RegExp('[?&]' + name + '=([^&#]*)').exec(window.location.search);
    if (!m) return '';
    var raw = m[1].replace(/\+/g, ' ');
    try { raw = decodeURIComponent(raw); } catch (e) { /* 원문 그대로 사용 */ }
    return raw;
  }

  var INVITE = { room: sanitizeRoom(readParam('room')), key: sanitizeKey(readParam('key')) };

  function hasInvite() { return INVITE.room.length > 0 && INVITE.key.length >= MIN_KEY_LEN; }

  // 붙여넣은 글(초대 링크 전체·room=·key= 쿼리·초대 지시문 전체)에서 방 ID와 초대 키를 뽑아냅니다.
  // 방 ID·초대 키를 코드에 두지 않고, 사용자가 붙여넣은 값에서만 읽습니다.
  function extractInvite(text) {
    // 붙여넣은 글에 섞여 들어오는 보이지 않는 문자(제로폭·BOM)·전각 공백·줄바꿈을 먼저 정리합니다.
    // (iOS에서 초대 링크를 붙여넣으면 \u200b 같은 문자가 끼어들어 room= · key= 를 못 찾는 일이 있습니다)
    var raw = String(text || '')
      .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')
      .replace(/[\u00A0\u3000]/g, ' ')
      .trim();
    if (raw.length > 100000) raw = raw.slice(0, 100000);   // 붙여넣은 글이 아주 길어도 한 번만 훑습니다
    if (raw.indexOf('room=') < 0 && raw.indexOf('key=') < 0) return null;
    function pick(name) {
      var token = name + '=';
      var at = raw.indexOf(token);
      while (at > 0 && '?&# \t\n('.indexOf(raw.charAt(at - 1)) < 0) at = raw.indexOf(token, at + 1);
      if (at < 0) return '';
      var end = raw.length;
      ['&', '#', ' ', '\t', '\n', ')'].forEach(function (ch) {
        var i = raw.indexOf(ch, at + token.length);
        if (i >= 0 && i < end) end = i;
      });
      var v = raw.slice(at + token.length, end).split('+').join(' ');
      try { v = decodeURIComponent(v); } catch (e) { /* 원문 그대로 사용 */ }
      return String(v || '').trim();
    }
    var room = sanitizeRoom(pick('room'));
    var key = sanitizeKey(pick('key'));
    if (!room && !key) return null;
    return { room: room, key: key };
  }

  // 방(ID) + 초대 키마다 localStorage를 따로 써서, 방의 내용이 다른 방으로 새지 않게 합니다.
  function stateKey() { return KEY_HEAD + '/room/' + INVITE.room + '/' + INVITE.key; }

  /* ------------------------------ 모드: 가족 회의실 ↔ AI 사단 관제실 ------------------------------ */

  // 방 ID가 ai_로 시작하면 AI 사단 관제실 모드, 그 밖(rm_ 등)은 가족 회의실 모드입니다.
  function modeOfRoom(room) { return /^ai[_-]/i.test(String(room || '')) ? 'ai' : 'family'; }

  // 두 방의 접속 정보를 모드별로 따로 기억합니다(같은 기기·브라우저의 localStorage에만).
  var BOOKMARKS_KEY = 'pickle-meeting-room/rooms';
  var MODE_KEY = 'pickle-meeting-room/mode';

  function loadBookmarks() {
    var out = { family: null, ai: null };
    try {
      var parsed = JSON.parse(localStorage.getItem(BOOKMARKS_KEY) || 'null');
      ['family', 'ai'].forEach(function (m) {
        var v = parsed && parsed[m];
        if (!v) return;
        var room = sanitizeRoom(v.room);
        var key = sanitizeKey(v.key);
        if (room && key.length >= MIN_KEY_LEN) out[m] = { room: room, key: key };
      });
    } catch (e) { /* 손상된 값은 무시하고 새로 저장합니다 */ }
    return out;
  }

  function saveBookmark(mode, room, key) {
    BOOKMARKS[mode === 'ai' ? 'ai' : 'family'] = { room: room, key: key };
    try { localStorage.setItem(BOOKMARKS_KEY, JSON.stringify(BOOKMARKS)); } catch (e) { /* 저장 실패 무시 */ }
  }

  var BOOKMARKS = loadBookmarks();
  var CURRENT_MODE = 'family';
  function isAi() { return CURRENT_MODE === 'ai'; }

  // 마지막으로 쓰던 모드(applyMode가 저장) — 기본 주소로 다시 들어왔을 때 어느 방을 열지 고릅니다.
  function loadSavedMode() {
    try { return localStorage.getItem(MODE_KEY) === 'ai' ? 'ai' : 'family'; } catch (e) { return 'family'; }
  }

  // 기본 주소 자동 입장에 쓸 방 — 마지막 모드의 방을 먼저, 없으면 저장된 다른 방.
  function savedRoomForAutoEntry() {
    var m = loadSavedMode();
    var saved = BOOKMARKS[m] || BOOKMARKS[m === 'ai' ? 'family' : 'ai'];
    if (!saved) return null;
    return { room: saved.room, key: saved.key, mode: modeOfRoom(saved.room) };
  }

  function inviteUrl(room, key) {
    return window.location.origin + window.location.pathname +
      '?room=' + encodeURIComponent(room) + '&key=' + encodeURIComponent(key);
  }

  /* ------------------------------ 팔레트 ------------------------------ */

  // 0번은 주봇 전용(노란 몸통 + 파란 귀/테두리)
  var PALETTE = [
    { body: '#FFD84D', ear: '#2F6BFF', ring: '#FFF0B8' },
    { body: '#7BE0C0', ear: '#1F8F68', ring: '#D2FBEE' },
    { body: '#FFB3C7', ear: '#C2416B', ring: '#FFE2EA' },
    { body: '#B39DFF', ear: '#5B45B8', ring: '#E9E2FF' },
    { body: '#FFC98A', ear: '#C4741F', ring: '#FFEDD6' },
    { body: '#8FD3FF', ear: '#2B6FA8', ring: '#DCF0FF' },
    { body: '#D6E96B', ear: '#7A8F1F', ring: '#F2F8CC' }
  ];

  // 상태 표시등 — 초록(접속) · 파랑(작업중) · 주황(한도 소진) · 빨강(접속 끊김)
  // RTDB 보안 규칙이 pickles[].status 문자열을 모두 허용하므로 DB 규칙은 그대로 둡니다.
  // 예전 데이터의 away(대기)는 offline(접속 끊김)으로 읽어 옵니다.
  var STATUS = {
    online:    { label: '접속',      color: '#16A34A', option: '접속(초록)' },
    working:   { label: '작업중',    color: '#2563EB', option: '작업중(파랑)' },
    exhausted: { label: '한도 소진', color: '#F97316', option: '한도 소진(주황)' },
    offline:   { label: '접속 끊김', color: '#DC2626', option: '접속 끊김(빨강)' }
  };
  var STATUS_ORDER = ['online', 'working', 'exhausted', 'offline'];
  var STATUS_ALIAS = { away: 'offline' };

  function normalizeStatus(v) {
    var s = STATUS_ALIAS[v] || v;
    return STATUS[s] ? s : 'online';
  }
  function statusLabel(s) { return (STATUS[s] || STATUS.online).label; }
  function statusColor(s) { return (STATUS[s] || STATUS.online).color; }

  /* ------------------------------ 상태 ------------------------------ */

  function uid(prefix) {
    return (prefix || 'id') + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
  }

  // 관제실 새 방이 비어 있을 때 앉혀 두는 사단 5개 에이전트 — 주봇(총괄) + PC1·PC2.
  var AI_SEED = [
    { id: 'p-jubot', name: '주봇', role: '총괄 지시자', color: 0, status: 'online' },
    { id: 'p-claude-pc1', name: '클로드PC1', role: 'PC1 홈피·DB', color: 3, status: 'online' },
    { id: 'p-codex-pc1', name: '코덱스PC1', role: 'PC1 크롤러·OCR', color: 4, status: 'online' },
    { id: 'p-claude-pc2', name: '클로드PC2', role: 'PC2 개발·시각화', color: 1, status: 'online' },
    { id: 'p-codex-pc2', name: '코덱스PC2', role: 'PC2 관제·자동화', color: 2, status: 'online' }
  ];

  // 초대받은 방의 초기 상태 — 데모 샘플 없이 주봇(가족) 또는 사단 5개 에이전트(관제실)만 앉혀 둡니다.
  function blankState() {
    var seed = modeOfRoom(INVITE.room) === 'ai' ? AI_SEED : [
      { id: 'p-jubot', name: '주봇', role: '회의 진행', color: 0, status: 'online' }
    ];
    return {
      version: 1,
      updatedAt: Date.now(),
      pickles: seed.map(function (p) {
        return { id: p.id, name: p.name, role: p.role, color: p.color, status: p.status };
      }),
      items: [],
      timeline: []
    };
  }

  var state = blankState();

  function loadState() {
    if (!INVITE.room || !INVITE.key) return blankState();
    try {
      var raw = localStorage.getItem(stateKey());
      if (!raw) return blankState();
      var s = JSON.parse(raw);
      return normalize(s) || blankState();
    } catch (e) {
      return blankState();
    }
  }

  // RTDB는 배열을 객체(키 "0"·"1"…)로 돌려주기도 하므로, 배열이든 객체든 같은 목록으로 읽습니다.
  function asList(v) {
    if (Array.isArray(v)) return v;
    if (!v || typeof v !== 'object') return [];
    return Object.keys(v).sort(function (a, b) {
      var na = /^\d+$/.test(a), nb = /^\d+$/.test(b);
      if (na && nb) return Number(a) - Number(b);
      if (na) return -1;
      if (nb) return 1;
      return a < b ? -1 : a > b ? 1 : 0;
    }).map(function (k) { return v[k]; });
  }

  // ts가 빠진 항목을 Date.now()로 채우면 정렬(a.ts - b.ts)에서 맨 아래로 튀어
  // 그 뒤에 온 정상 응답까지 가립니다(외부 봇이 ts 없이 쓴 메시지에서 실제 발생).
  // 그래서 배열 안 원래 위치를 지키는 시각을 채웁니다.
  //  · 유효한 ts(양수)는 그대로 둡니다.
  //  · 누락 항목은 앞 항목 ts+1, 배열 맨 앞이면 뒤의 첫 유효 ts-1(유효 ts가 하나도 없으면 0,1,2…).
  function fillMissingTs(list) {
    var out = [];
    var i, ts, last = null, next = null, any = false;
    for (i = 0; i < list.length; i++) {
      ts = Number(list[i] && list[i].ts);
      out[i] = ts > 0 ? ts : null;
      if (out[i] !== null) any = true;
    }
    if (!any) {
      for (i = 0; i < list.length; i++) out[i] = i;
      return out;
    }
    // 앞에서부터 — 앞 항목 ts+1 로 이어 붙입니다.
    for (i = 0; i < list.length; i++) {
      if (out[i] === null && last !== null) out[i] = last + 1;
      if (out[i] !== null) last = out[i];
    }
    // 맨 앞쪽에서 아직 빈 자리(앞에 유효 ts가 없던 자리)는 뒤 ts-1 로 채웁니다(1970년 표시 방지).
    for (i = list.length - 1; i >= 0; i--) {
      if (out[i] === null) out[i] = Math.max(1, next - 1);
      next = out[i];
    }
    return out;
  }

  function normalize(s) {
    if (!s || typeof s !== 'object') return null;
    var out = {
      version: 1,
      updatedAt: Number(s.updatedAt) || Date.now(),
      pickles: [],
      items: [],
      timeline: []
    };
    asList(s.pickles).forEach(function (p, i) {
      if (!p || typeof p.name !== 'string' || !p.name.trim()) return;
      out.pickles.push({
        id: String(p.id || uid('p')),
        name: String(p.name).slice(0, 24),
        role: typeof p.role === 'string' ? p.role.slice(0, 40) : '합류한 피클',
        color: Number.isFinite(p.color) ? ((Number(p.color) % PALETTE.length) + PALETTE.length) % PALETTE.length : i % PALETTE.length,
        status: normalizeStatus(p.status)
      });
    });
    var items = asList(s.items).filter(function (it) { return !!(it && typeof it.title === 'string' && it.title.trim()); });
    var itemTs = fillMissingTs(items);
    items.forEach(function (it, i) {
      out.items.push({
        id: String(it.id || uid('i')),
        title: String(it.title).slice(0, 160),
        type: it.type === 'todo' ? 'todo' : 'agenda',
        done: !!it.done,
        owner: typeof it.owner === 'string' ? it.owner.slice(0, 24) : '',
        ts: itemTs[i]
      });
    });
    var timeline = asList(s.timeline).filter(function (m) { return !!(m && typeof m.text === 'string' && m.text.trim()); });
    var timelineTs = fillMissingTs(timeline);
    timeline.forEach(function (m, i) {
      var msg = {
        id: String(m.id || uid('t')),
        who: String(m.who || '피클').slice(0, 24),
        text: String(m.text).slice(0, MAX_CHAT_TEXT),
        ts: timelineTs[i],
        kind: m.kind === 'note' ? 'note' : 'pickle'
      };
      var img = safeImage(m.image);
      if (img) msg.image = img;
      // 답장 인용(replyTo) — 옛 기록에는 없는 필드라 있으면 그대로 읽고, 모양이 틀리면 버립니다.
      var rep = normalizeReply(m.replyTo);
      if (rep) msg.replyTo = rep;
      // 👀 수신 접수(seen) — 받는 쪽(주봇·감시 스크립트)이 남기는 표시입니다.
      // 옛 기록에는 없는 필드라 있을 때만 얇게 남기고, 모양이 틀리면 버립니다.
      var seen = normalizeSeen(m.seen);
      if (!seen && (m.ack === '👀' || m.ack === true)) seen = true;   // 옛 표기 호환
      if (seen) msg.seen = seen;
      out.timeline.push(msg);
    });
    return out;
  }

  // 말풍선 사진은 data:image/... 만 허용합니다(다른 스킴·스크립트 주입 차단).
  function safeImage(v) {
    if (typeof v !== 'string') return '';
    if (v.slice(0, 11) !== 'data:image/') return '';
    if (!/^data:image\/(jpeg|jpg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(v)) return '';
    if (v.length > MAX_IMAGE_CHARS) return '';
    return v;
  }

  // 👀 수신 접수(seen)는 받는 쪽(주봇·감시 스크립트)이 따로 찍는 값입니다. 이 앱은 방 전체를 PUT하므로,
  // 오랙된 사본을 들고 있던 기기의 저장 한 번에 표시가 통째로 지워질 수 있습니다. 그래서 이미 알고 있던
  // seen을 메시지 id 기준으로 다시 붙여, 다음 저장 때 함께 실려 복구되게 합니다(지금 화면도 유지).
  function keepSeen(next, prev) {
    if (!next || !prev || !next.timeline || !prev.timeline) return;
    var known = {};
    var i, m;
    for (i = 0; i < prev.timeline.length; i++) {
      m = prev.timeline[i];
      if (m && m.id && m.seen) known[m.id] = m.seen;
    }
    for (i = 0; i < next.timeline.length; i++) {
      m = next.timeline[i];
      if (m && m.id && !m.seen && known[m.id]) m.seen = known[m.id];
    }
  }

  function save() {
    if (!INVITE.room || !INVITE.key) return;   // 초대 없이 열린 잠금 화면에서는 아무것도 저장하지 않는다
    state.updatedAt = Date.now();
    trimTimeline();
    saveLocal();
    Sync.push();
  }

  // 사진이 쌓이면 localStorage(약 5MB) 용량을 넘길 수 있습니다.
  // 넘칠 때만 오래된 사진부터 빼고 다시 저장해, 기록 자체가 날아가지 않게 합니다.
  function saveLocal() {
    try {
      localStorage.setItem(stateKey(), JSON.stringify(state));
      return;
    } catch (e) { /* 용량 초과 — 아래에서 사진만 빼고 재시도 */ }
    var slim = JSON.parse(JSON.stringify(state));
    slim.timeline.forEach(function (m) { delete m.image; });
    try { localStorage.setItem(stateKey(), JSON.stringify(slim)); } catch (e2) { /* 그래도 실패하면 포기 */ }
  }

  function trimTimeline() {
    if (state.timeline.length > MAX_TL) {
      state.timeline = state.timeline.slice(state.timeline.length - MAX_TL);
    }
  }

  /* ------------------------------ DOM 헬퍼 ------------------------------ */

  function $(sel, root) { return (root || document).querySelector(sel); }
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function fmtTime(ts) {
    var d = new Date(ts);
    var hh = String(d.getHours()).padStart(2, '0');
    var mm = String(d.getMinutes()).padStart(2, '0');
    return hh + ':' + mm;
  }
  function colorOf(p) {
    var c = PALETTE[(p.color || 0) % PALETTE.length];
    return c || PALETTE[0];
  }
  function pickleNameById(name) {
    for (var i = 0; i < state.pickles.length; i++) if (state.pickles[i].name === name) return state.pickles[i];
    return null;
  }

  function pickleSvg(color, withClass) {
    var c = color || PALETTE[0];
    return '' +
      '<svg class="' + (withClass ? 'char-svg' : 'pickle-svg') + '" viewBox="0 0 100 104" aria-hidden="true" focusable="false">' +
        '<ellipse cx="22" cy="27" rx="13" ry="13" fill="' + c.ear + '"/>' +
        '<ellipse cx="78" cy="27" rx="13" ry="13" fill="' + c.ear + '"/>' +
        '<ellipse cx="22" cy="27" rx="6" ry="6" fill="#FFFFFF" opacity=".45"/>' +
        '<ellipse cx="78" cy="27" rx="6" ry="6" fill="#FFFFFF" opacity=".45"/>' +
        '<ellipse cx="36" cy="94" rx="10" ry="5" fill="' + c.ear + '"/>' +
        '<ellipse cx="64" cy="94" rx="10" ry="5" fill="' + c.ear + '"/>' +
        '<rect x="14" y="28" width="72" height="66" rx="31" fill="' + c.body + '" stroke="' + c.ear + '" stroke-width="4.5"/>' +
        '<ellipse cx="34" cy="46" rx="11" ry="7" fill="#FFFFFF" opacity=".38"/>' +
        '<ellipse cx="38" cy="63" rx="5.5" ry="7" fill="#2A2418" class="eye"/>' +
        '<ellipse cx="62" cy="63" rx="5.5" ry="7" fill="#2A2418" class="eye"/>' +
        '<ellipse cx="30" cy="74" rx="6" ry="4" fill="#FF8FB1" opacity=".55"/>' +
        '<ellipse cx="70" cy="74" rx="6" ry="4" fill="#FF8FB1" opacity=".55"/>' +
        '<path d="M44 78 q6 6.5 12 0" stroke="#2A2418" stroke-width="3" fill="none" stroke-linecap="round"/>' +
      '</svg>';
  }

  /* ------------------------------ 출석 보드 ------------------------------ */

  var attendList = $('#attendList');
  var attendCount = $('#attendCount');

  /* ------------------------------ 부대장 승계 (관제실) ------------------------------ */

  // 주봇이 한도 소진(exhausted)·접속 끊김(offline)이면 코덱스PC2가 임시 대장을 맡습니다.
  // 부대장은 사단 내 오더 조율·마이너 재지시만 대행하고, 결제·개인정보·대외 발신·삭제·예약 변경은 대장님 승인을 받습니다.
  var DEPUTY = { lead: '주봇', leadId: 'p-jubot', deputy: '코덱스PC2' };
  var DEPUTY_REASON = { exhausted: '한도 소진', offline: '접속 끊김' };

  function leadPickle() {
    for (var i = 0; i < state.pickles.length; i++) {
      var p = state.pickles[i];
      if (p.id === DEPUTY.leadId || p.name === DEPUTY.lead) return p;
    }
    return null;
  }

  // 승계가 필요한 순간이면 { status, lead, reason } 을, 아니면 null 을 돌려줍니다.
  function deputyState() {
    if (!isAi()) return null;   // 부대장 승계는 관제실 모드 전용입니다
    var lead = leadPickle();
    if (!lead) return null;
    var s = normalizeStatus(lead.status);
    if (s !== 'exhausted' && s !== 'offline') return null;
    return { status: s, lead: lead.name, reason: DEPUTY_REASON[s] };
  }

  // 사단 현황 바의 대행 배너와 코덱스PC2 카드의 '임시 대장' 배지를 상태에 맞춰 켜고 끕니다.
  function renderDeputy() {
    var d = deputyState();
    var banner = $('#deputyBanner');
    if (banner) {
      banner.hidden = !d;
      if (d) banner.dataset.status = d.status;
      else banner.removeAttribute('data-status');
      var title = $('#deputyBannerTitle');
      if (title) {
        title.textContent = d
          ? '⚠️ ' + d.lead + ' ' + d.reason + ' — 부대장 승계 가동 중 (임시 대장: ' + DEPUTY.deputy + ')'
          : '';
      }
    }
    Array.prototype.forEach.call(attendList ? attendList.children : [], function (li) {
      if (li.dataset.name !== DEPUTY.deputy) return;
      li.classList.toggle('is-deputy', !!d);
      var row = li.querySelector('.attend-name-row');
      if (!row) return;
      var badge = row.querySelector('.deputy-badge');
      if (d && !badge) row.appendChild(el('span', 'deputy-badge', '임시 대장'));
      else if (!d && badge) badge.remove();
    });
  }

  function renderAttend() {
    renderCount.attend += 1;
    attendList.textContent = '';
    state.pickles.forEach(function (p) {
      var li = el('li', 'attend-item');
      li.dataset.id = p.id;
      li.dataset.name = p.name;

      var face = el('span', 'attend-face');
      face.innerHTML = pickleSvg(colorOf(p), false);

      li.dataset.status = p.status;

      var meta = el('div', 'attend-meta');
      var nameRow = el('div', 'attend-name-row');
      var dot = el('span', 'status-dot');
      dot.dataset.status = p.status;
      dot.title = statusLabel(p.status);
      dot.setAttribute('aria-hidden', 'true');
      nameRow.appendChild(dot);
      nameRow.appendChild(el('span', 'attend-name', p.name));
      if (isAi()) {
        var grp = agentGroup(p);
        if (grp) nameRow.appendChild(el('span', 'agent-tag', grp));
      }
      var rl = el('div', 'attend-role', p.role || '합류한 피클');
      meta.appendChild(nameRow);
      meta.appendChild(rl);

      var right = el('div', 'attend-right');
      var sel = el('select', 'status-select');
      sel.setAttribute('aria-label', p.name + ' 상태');
      STATUS_ORDER.forEach(function (s) {
        // 관제실에서는 상태 이름이 짧은 대시보드 라벨(접속·작업중·한도 소진·중단)을 씁니다.
        var label = isAi()
          ? { online: '접속', working: '작업중', exhausted: '한도 소진', offline: '중단' }[s]
          : STATUS[s].option;
        var o = el('option', null, label);
        o.value = s;
        if (p.status === s) o.selected = true;
        sel.appendChild(o);
      });
      sel.dataset.status = p.status;
      sel.addEventListener('change', function () {
        p.status = sel.value;
        sel.dataset.status = p.status;
        li.dataset.status = p.status;
        dot.dataset.status = p.status;
        dot.title = statusLabel(p.status);
        react(p.name, statusLabel(p.status) + ' 상태로 바꿨어요');
        save();
        renderAttendSummary();
        renderTargets();   // 대상 칩 색·순서(접속·작업중 우선)도 다시 맞춥니다
      });

      var del = el('button', 'attend-del', '×');
      del.type = 'button';
      del.setAttribute('aria-label', p.name + ' 퇴근시키기');
      del.addEventListener('click', function () {
        state.pickles = state.pickles.filter(function (x) { return x.id !== p.id; });
        save();
        renderAll();
      });

      var wrap = el('div', 'attend-actions');
      wrap.appendChild(sel);
      wrap.appendChild(del);
      right.appendChild(wrap);

      // 카드(얼굴 + 이름)를 누르면 그 피클을 채팅 대상으로 지정하고 채팅 탭으로 넘어갑니다.
      // RTDB에는 새 필드를 만들지 않고, 전송할 때 text 맨 앞에 "@이름 "만 붙입니다.
      var pick = el('button', 'attend-pick');
      pick.type = 'button';
      pick.setAttribute('aria-label', p.name + '에게 지시하기');
      pick.title = p.name + '에게 지시 — 채팅 대상으로 지정';
      pick.appendChild(face);
      pick.appendChild(meta);
      pick.addEventListener('click', function () {
        setTarget(p.name);
        showTab('chat', true);
      });

      li.appendChild(pick);
      li.appendChild(right);
      attendList.appendChild(li);
    });
    renderAttendSummary();
    renderTargetState();
    renderSig.attend = picklesSignature();
  }

  // 관제실 카드에 붙는 소속 태그 — 클로드PC1·코덱스PC1은 PC1, PC2는 PC2, 주봇은 총괄.
  function agentGroup(p) {
    if (/PC1/i.test(p.name)) return 'PC1';
    if (/PC2/i.test(p.name)) return 'PC2';
    if (p.name === '주봇') return '총괄';
    return '';
  }

  // 상단 요약 — "2마리 참석 · 접속 2" 처럼 상태별 인원을 표시합니다.
  function renderAttendSummary() {
    var n = state.pickles.length;
    attendCount.textContent = isAi() ? n + '개 에이전트' : n + '마리 참석';
    var box = $('#attendStatus');
    if (!box) return;
    box.textContent = '';
    var first = true;
    STATUS_ORDER.forEach(function (s) {
      var c = state.pickles.filter(function (p) { return p.status === s; }).length;
      if (!c) return;
      if (!first) box.appendChild(document.createTextNode(' · '));
      first = false;
      var seg = el('span', 'status-sum');
      seg.dataset.status = s;
      seg.appendChild(el('i', 'status-sum-dot'));
      seg.appendChild(document.createTextNode(statusLabel(s) + ' ' + c));
      seg.title = statusLabel(s) + ' ' + c + (isAi() ? '개' : '마리');
      box.appendChild(seg);
    });
    renderAiSummary();
    renderDeputy();
  }

  // 관제실 상단 요약 배지 — 접속 · 작업중 · 한도소진 · 중단(접속 끊김) · 미완료 일감.
  function renderAiSummary() {
    renderSig.ai = aiSummarySignature();
    if (!isAi()) return;
    var counts = { online: 0, working: 0, exhausted: 0, offline: 0 };
    state.pickles.forEach(function (p) { counts[normalizeStatus(p.status)] += 1; });
    setText('#statOnline', counts.online);
    setText('#statWorking', counts.working);
    setText('#statExhausted', counts.exhausted);
    setText('#statOffline', counts.offline);
    setText('#statOpen', state.items.filter(function (it) { return !it.done; }).length);
  }

  function setText(sel, value) {
    var n = $(sel);
    if (n) n.textContent = String(value);
  }

  /* ------------------------------ 안건 / 할 일 ------------------------------ */

  var itemList = $('#itemList');
  var itemEmpty = $('#itemEmpty');
  var itemProgress = $('#itemProgress');
  var ownerSelect = $('#itemOwner');
  var filter = 'all';

  function renderOwnerSelect() {
    var current = ownerSelect.value;
    ownerSelect.textContent = '';
    var all = el('option', null, '담당 미정');
    all.value = '';
    ownerSelect.appendChild(all);
    state.pickles.forEach(function (p) {
      var o = el('option', null, p.name);
      o.value = p.name;
      ownerSelect.appendChild(o);
    });
    if (current && Array.from(ownerSelect.options).some(function (o) { return o.value === current; })) {
      ownerSelect.value = current;
    }
    renderSig.owner = ownersSignature();
  }

  function visibleItems() {
    return state.items.filter(function (it) {
      if (filter === 'agenda' || filter === 'todo') return it.type === filter;
      if (filter === 'open') return !it.done;
      return true;
    });
  }

  function buildItemRow(it) {
    var li = el('li', 'item' + (it.done ? ' is-done' : ''));
    li.dataset.id = it.id;

    var cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'item-check';
    cb.checked = it.done;
    cb.setAttribute('aria-label', it.title + ' 완료');
    cb.addEventListener('change', function () {
      it.done = cb.checked;
      react(null, (cb.checked ? '완료! ' : '다시 진행할게요. ') + '“' + short(it.title) + '”');
      save();
      renderItems();
      renderChat();
    });

    var body = el('div', 'item-body');
    var title = el('div', 'item-title', it.title);
    var meta = el('div', 'item-meta');
    var tagText = it.type === 'todo' ? '할 일' : (isAi() ? '일감' : '안건');
    var tag = el('span', 'tag ' + (it.type === 'todo' ? 'tag-todo' : 'tag-agenda'), tagText);
    meta.appendChild(tag);

    var owner = it.owner && pickleNameById(it.owner) ? it.owner : (it.owner || '담당 미정');
    if (isAi() && it.owner) {
      // 담당자 배지 — 그 에이전트의 현재 상태 색 점을 함께 보여 줍니다.
      var ob = el('span', 'owner-badge');
      var op = pickleNameById(it.owner);
      if (op) {
        ob.dataset.status = op.status;
        ob.appendChild(el('i', 'owner-dot'));
        ob.appendChild(document.createTextNode(owner));
      } else {
        ob.textContent = owner;
      }
      meta.appendChild(ob);
    } else {
      meta.appendChild(el('span', null, owner));
    }
    meta.appendChild(el('span', null, fmtTime(it.ts)));
    body.appendChild(title);
    body.appendChild(meta);

    var del = el('button', 'item-del', '×');
    del.type = 'button';
    del.setAttribute('aria-label', it.title + ' 삭제');
    del.addEventListener('click', function () {
      state.items = state.items.filter(function (x) { return x.id !== it.id; });
      save();
      renderItems();
    });

    li.appendChild(cb);
    li.appendChild(body);
    li.appendChild(del);
    return li;
  }

  // 관제실 일감 큐의 구분 줄 — 미완료 일감 / 완료 일감.
  function queueHead(label, n, kind) {
    var li = el('li', 'queue-head');
    li.dataset.kind = kind;
    li.appendChild(el('span', 'queue-head-label', label));
    li.appendChild(el('span', 'queue-head-count', String(n)));
    return li;
  }

  function renderItems() {
    renderCount.items += 1;
    itemList.textContent = '';
    var list = visibleItems();

    if (isAi()) {
      // 일감 큐: 미완료를 먼저, 완료를 아래에 나눠서 보여 줍니다.
      var open = list.filter(function (it) { return !it.done; });
      var done = list.filter(function (it) { return it.done; });
      if (open.length) {
        itemList.appendChild(queueHead('미완료 일감', open.length, 'open'));
        open.forEach(function (it) { itemList.appendChild(buildItemRow(it)); });
      }
      if (done.length) {
        itemList.appendChild(queueHead('완료 일감', done.length, 'done'));
        done.forEach(function (it) { itemList.appendChild(buildItemRow(it)); });
      }
    } else {
      list.forEach(function (it) { itemList.appendChild(buildItemRow(it)); });
    }

    itemEmpty.hidden = list.length > 0;
    itemEmpty.textContent = isAi()
      ? '아직 등록된 일감이 없어요. 새 일감을 등록해 보세요.'
      : '아직 안건이 없어요. 첫 안건을 추가해 보세요.';

    var total = state.items.length;
    var doneCount = state.items.filter(function (it) { return it.done; }).length;
    itemProgress.textContent = isAi()
      ? '미완료 ' + (total - doneCount) + ' · 완료 ' + doneCount + ' / ' + total
      : doneCount + ' / ' + total + ' 완료';
    renderDockBadges();
    renderAiSummary();
    renderSig.items = itemsSignature();
  }

  function short(t) { return t.length > 22 ? t.slice(0, 22) + '…' : t; }

  document.querySelectorAll('.chip-btn').forEach(function (btn) {
    btn.addEventListener('click', function () {
      filter = btn.dataset.filter;
      document.querySelectorAll('.chip-btn').forEach(function (b) {
        b.classList.toggle('is-active', b === btn);
      });
      renderItems();
    });
  });

  $('#formItem').addEventListener('submit', function (e) {
    e.preventDefault();
    var input = $('#itemTitle');
    var title = input.value.trim();
    if (!title) return;
    var item = {
      id: uid('i'),
      title: title.slice(0, 120),
      type: $('#itemType').value === 'todo' ? 'todo' : 'agenda',
      done: false,
      owner: ownerSelect.value || '',
      ts: Date.now()
    };
    state.items.push(item);
    input.value = '';
    save();
    if (filter === 'todo' && item.type === 'agenda') filter = 'all';
    if (filter === 'agenda' && item.type === 'todo') filter = 'all';
    document.querySelectorAll('.chip-btn').forEach(function (b) {
      b.classList.toggle('is-active', b.dataset.filter === filter);
    });
    react(null, '새 ' + (item.type === 'todo' ? '할 일' : '안건') + ' “' + short(item.title) + '” 추가했어요');
    renderItems();
    renderChat();
  });

  /* ------------------------------ 채팅방 (말풍선 대화) ------------------------------ */

  var chatFeed = $('#chatFeed');
  var chatEmpty = $('#chatEmpty');
  var chatCount = $('#chatCount');
  var lastChatId = null;

  // 렌더 서명 — 각 영역을 마지막으로 그렸을 때의 데이터 요약입니다.
  // renderAll()은 서명이 바뀐 영역만 다시 그립니다(관제실에서 몇 초마다 오는 원격 갱신으로
  // 채팅 목록 전체가 지워졌다 다시 그려지며 화면이 깜빡이던 문제를 막습니다).
  var renderSig = { attend: '', targets: '', owner: '', items: '', chat: '', typing: null, ai: '' };
  // 실서버 점검용 렌더 횟수 — pickles 상태만 바뀔 때 채팅 목록이 다시 그려지지 않는지 실측합니다.
  var renderCount = { chat: 0, attend: 0, items: 0, typing: 0 };
  var typingNodes = [];   // 채팅 목록 뒤에 붙는 '작업중' ••• 말풍선들 — 목록과 따로 관리합니다

  /* ---------------------- 대상 지정 (@멘션) ---------------------- */

  // RTDB 보안 규칙이 timeline 항목에 { id, who, text, ts, kind }만 허용하므로
  // 대상 지정은 새 필드를 만들지 않고 text 맨 앞의 "@이름 " 말머리로만 저장합니다.
  // (그 말머리를 말풍선에서 컬러 배지로 그려 누구에게 보낸 지시인지 보이게 합니다.)
  var targetName = '';   // '' = 전체

  var pickTargetChips = $('#targetChips');

  // 접속 → 작업중 → 한도 소진 → 접속 끊김 순으로 정렬해 지금 일하는 피클을 앞에 둡니다.
  function orderedPickles() {
    return state.pickles.slice().sort(function (a, b) {
      return STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status);
    });
  }

  function renderTargets(reveal) {
    var wrap = pickTargetChips;
    if (!wrap) return;
    if (targetName && !pickleNameById(targetName)) targetName = '';   // 퇴근한 피클이면 전체로
    // 목록을 다시 그릴 때마다 스크롤이 0으로 튀지 않게 위치를 기억해 둡니다.
    // (관제실은 피클 상태가 자주 바뀌어 다시 그리는 일이 많습니다.)
    var keepLeft = wrap.scrollLeft;
    wrap.textContent = '';

    var all = el('button', 'target-chip' + (targetName ? '' : ' is-active'), '전체');
    all.type = 'button';
    all.dataset.target = '';
    all.title = '전체 피클에게 보내기';
    all.setAttribute('aria-pressed', targetName ? 'false' : 'true');
    wrap.appendChild(all);

    orderedPickles().forEach(function (p) {
      var on = targetName === p.name;
      var chip = el('button', 'target-chip' + (on ? ' is-active' : ''));
      chip.type = 'button';
      chip.dataset.target = p.name;
      chip.setAttribute('aria-pressed', on ? 'true' : 'false');
      // 점 색은 피클 고유색이 아니라 현재 상태 색(초록/파랑/주황/빨강) — 지금 누가 들어와 있는지 한눈에.
      // 피클 고유색은 점 둘레의 얇은 링으로 남겨 두어 누구인지도 함께 읽힙니다.
      var c = colorOf(p);
      var dot = el('span', 'target-dot');
      dot.dataset.status = p.status;
      dot.style.background = statusColor(p.status);
      dot.style.boxShadow = '0 0 0 1.5px ' + c.ear;
      chip.appendChild(dot);
      chip.appendChild(document.createTextNode(p.name));
      chip.title = p.name + '에게 지시 · ' + statusLabel(p.status);
      if (p.status !== 'online') {
        var st = el('span', 'target-state', statusLabel(p.status));
        st.dataset.status = p.status;
        chip.appendChild(st);
      }
      wrap.appendChild(chip);
    });

    // 선택된 칩이 스크롤 밖에 있으면 보이게 맞춥니다.
    wrap.scrollLeft = keepLeft;
    var active = wrap.querySelector('.target-chip.is-active');
    if (reveal && active && wrap.scrollWidth > wrap.clientWidth) {
      var a = active.getBoundingClientRect();
      var w = wrap.getBoundingClientRect();
      if (a.left < w.left - 1) wrap.scrollLeft += a.left - w.left - 8;
      else if (a.right > w.right + 1) wrap.scrollLeft += a.right - w.right + 8;
    }
    requestAnimationFrame(updateTargetNav);
    renderTargetState();
    renderSig.targets = targetsSignature();
  }

  // 입력창 안내문과 접속자 카드 강조를 현재 대상에 맞춥니다.
  function renderTargetState() {
    var input = $('#chatText');
    var form = $('#formChat');
    if (form) form.classList.toggle('is-targeted', !!targetName);
    if (input) {
      input.placeholder = targetName
        ? targetName + (isAi() ? '에게 보낼 오더 입력...' : '에게 보낼 메시지 입력...')
        : isTouchPrimary()
          ? (isAi() ? '오더·보고를 입력하세요' : '메시지를 입력하세요')
          : (isAi() ? '오더·보고를 입력하고 Enter' : '메시지를 입력하고 Enter');
    }
    var items = document.querySelectorAll('.attend-item');
    for (var i = 0; i < items.length; i++) {
      var on = !!targetName && items[i].dataset.name === targetName;
      items[i].classList.toggle('is-target', on);
      var btn = items[i].querySelector('.attend-pick');
      if (btn) btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  }

  function setTarget(name) {
    targetName = name && pickleNameById(name) ? name : '';
    renderTargets(true);   // 대상이 바뀔 때만 그 칩이 보이게 스크롤을 맞춥니다
  }

  if (pickTargetChips) {
    pickTargetChips.addEventListener('click', function (e) {
      var n = e.target;
      while (n && n !== pickTargetChips && !(n.classList && n.classList.contains('target-chip'))) n = n.parentNode;
      if (!n || n === pickTargetChips) return;
      setTarget(n.dataset.target || '');
      var input = $('#chatText');
      if (input) input.focus();
    });
  }

  // 대상 칩 바 가로 이동 — PC 웹에는 터치 스와이프가 없고 스크롤바도 숨겨 두어
  // 오른쪽에 가려진 피클(관제실의 특허워치 등)을 고를 수 없었습니다.
  // ① 마우스 세로 휠을 가로 스크롤로 바꾸고 ② 넘길 내용이 있을 때만 좌·우 화살표를 보입니다.
  function targetOverflow() {
    if (!pickTargetChips) return 0;
    return pickTargetChips.scrollWidth - pickTargetChips.clientWidth;
  }

  function updateTargetNav() {
    if (!pickTargetChips) return;
    var bar = $('#targetBar');
    var prev = $('#targetPrev');
    var next = $('#targetNext');
    var max = targetOverflow();
    var canScroll = max > 2;
    if (bar) bar.classList.toggle('can-scroll', canScroll);
    if (prev) prev.disabled = !canScroll || pickTargetChips.scrollLeft <= 2;
    if (next) next.disabled = !canScroll || pickTargetChips.scrollLeft >= max - 2;
  }

  function nudgeTargets(dir) {
    if (!pickTargetChips) return;
    var max = targetOverflow();
    if (max <= 0) return;
    var step = Math.max(140, Math.round(pickTargetChips.clientWidth * 0.8)) * dir;
    // 목록이 자주 다시 그려지는 관제실에서는 부드러운 이동이 중간에 취소되어 위치가 사라질 수 있어
    // 한 번에 정확히 옮기고 바로 화살표 상태를 다시 계산합니다.
    pickTargetChips.scrollLeft = Math.max(0, Math.min(max, pickTargetChips.scrollLeft + step));
    updateTargetNav();
  }

  (function wireTargetNav() {
    var prev = $('#targetPrev');
    var next = $('#targetNext');
    if (prev) prev.addEventListener('click', function () { nudgeTargets(-1); });
    if (next) next.addEventListener('click', function () { nudgeTargets(1); });
    if (!pickTargetChips) return;
    // 세로 휠 → 가로 스크롤 (넘길 게 없으면 페이지 스크롤을 그대로 둡니다)
    pickTargetChips.addEventListener('wheel', function (e) {
      if (!targetOverflow()) return;
      var dx = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      if (!dx) return;
      e.preventDefault();
      pickTargetChips.scrollLeft += dx;
    }, { passive: false });
    pickTargetChips.addEventListener('scroll', updateTargetNav);
    window.addEventListener('resize', updateTargetNav);
    // 목록이 바뀌거나 폰트가 늦게 로드되면 폭이 달라지므로 다시 계산합니다.
    setTimeout(updateTargetNav, 60);
    setTimeout(updateTargetNav, 600);
  })();

  // "@이름 …"으로 시작하면 @이름을 컬러 배지로 분리해 그립니다.
  function fillBubble(bubble, text) {
    var m = /^@([^\s@]{1,24})(?:\s+|$)/.exec(text);
    if (!m) { bubble.textContent = text; return; }
    var name = m[1];
    var p = pickleNameById(name);
    var badge = el('span', 'mention-badge', '@' + name);
    if (p) {
      var c = colorOf(p);
      badge.style.background = c.ring;
      badge.style.borderColor = c.ear;
    }
    bubble.appendChild(badge);
    var rest = text.slice(m[0].length);
    if (rest) bubble.appendChild(document.createTextNode(rest));
  }

  /* ---------------------- 답장(replyTo) — 카톡식 인용 답장 ---------------------- */

  // 인용 미리보기는 언제나 한 줄 — 줄바꿈·연속 공백을 접고 길면 자릅니다.
  function oneLineText(v) {
    return String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
  }

  // 사진만 있는 말풍선은 본문이 '📷 사진'이라 그대로 한 줄 미리보기가 됩니다.
  function replySnippet(text) {
    var t = oneLineText(text);
    if (t === '📷 사진') return t;
    t = t.replace(/^@([^\s@]{1,24})\s+/, '');   // 말머리 @이름 은 누가(who)로 이미 보입니다
    return t.slice(0, MAX_REPLY_SNIPPET);
  }

  // RTDB 규칙은 timeline/$id 안에 추가 필드를 막지 않으므로 replyTo = { id, who, text }를 함께 저장합니다.
  // 본문(text)은 기존 8000자 규칙 그대로라, 옛 버전 클라이언트·에이전트도 replyTo를 모른 채 본문을 정상 수신합니다.
  function normalizeReply(v) {
    if (!v || typeof v !== 'object') return null;
    var id = typeof v.id === 'string' ? v.id.slice(0, 64) : '';
    if (!id) return null;
    return {
      id: id,
      who: String(v.who || '피클').slice(0, 24),
      text: replySnippet(v.text)
    };
  }

  /* ---------------------- 👀 수신 접수(seen) — 받는 쪽이 남기는 접수 표시 ---------------------- */

  // 받는 쪽(주봇·에이전트·감시 스크립트)이 RTDB timeline 항목에 남기는 표시를 읽습니다.
  //  · seen: true            → 접수됨
  //  · seen: 1796084891890   → 접수 시각(ms)
  //  · seen: { who, ts }     → 누가·언제 (who 는 "주봇, 모모"처럼 이어 붙인 문자열도 허용)
  //  · ack: "👀"            → 옛 표기 호환 (normalize에서 처리)
  // 읽은 값은 true(접수됨) 또는 { who?, ts? } 로 정규화해 화면에 시간 옆 작은 👀 배지로 보여 줍니다.
  // ⚠️ { } 로 정규화하면 안 됩니다 — RTDB는 빈 객체를 없는 것으로 보고 내 PUT 때 지워 버립니다.
  function normalizeSeen(v) {
    if (v === true) return true;
    if (typeof v === 'number' && isFinite(v) && v > 0) return { ts: Math.round(v) };
    if (typeof v === 'string') {
      var t = v.trim();
      if (!t || t === 'false' || t === '0') return null;
      if (/^\d{10,}$/.test(t)) return { ts: Number(t) };
      return null;
    }
    if (v && typeof v === 'object') {
      var out = {};
      var who = v.who || v.by;
      if (Array.isArray(who)) {
        who = who.filter(function (x) { return typeof x === 'string' && x.trim(); }).join(', ');
      }
      if (typeof who === 'string' && who.trim()) out.who = who.trim().slice(0, 48);
      var ts = Number(v.ts || v.at || 0);
      if (isFinite(ts) && ts > 0) out.ts = Math.round(ts);
      return (out.who || out.ts) ? out : true;   // 내용이 없으면 '접수됨'만
    }
    return null;
  }

  // 👀 배지 — 우리 쪽(나·주봇) 말풍선의 시간 옆에만 붙습니다. 누가·언제 접수했는지는 title·aria로 안내합니다.
  function buildSeenBadge(m) {
    if (!m || !m.seen) return null;
    var s = (m.seen && typeof m.seen === 'object') ? m.seen : {};
    var bits = [];
    if (s.who) bits.push(s.who + ' 접수');
    if (s.ts) {
      var when = fmtDate(s.ts) === fmtDate(m.ts) ? fmtTime(s.ts) : fmtDate(s.ts) + ' ' + fmtTime(s.ts);
      bits.push(when);
    }
    var tip = bits.length ? '👀 ' + bits.join(' · ') : '👀 수신 접수';
    var badge = el('span', 'msg-seen', '👀');
    badge.title = tip;
    badge.setAttribute('role', 'img');
    badge.setAttribute('aria-label', tip);
    return badge;
  }

  // 대상이 정해져 있으면 이미 @이름을 직접 쓴 경우를 빼고 말머리를 붙입니다.
  function withTarget(text) {
    if (!targetName) return text;
    var at = '@' + targetName;
    if (text.slice(0, at.length) === at) {
      var next = text.charAt(at.length);
      if (!next || /\s/.test(next)) return text;
    }
    return at + ' ' + text;
  }

  function addLine(who, text, kind, image, reply) {
    var line = {
      id: uid('t'),
      who: who,
      text: String(text).slice(0, MAX_CHAT_TEXT),
      ts: Date.now(),
      kind: kind === 'note' ? 'note' : 'pickle'
    };
    var img = safeImage(image);
    if (img) line.image = img;
    var rep = normalizeReply(reply);
    if (rep) line.replyTo = rep;   // 답장이면 인용 대상만 덧붙임 — 본문(text)은 그대로
    state.timeline.push(line);
    if (state.timeline.length > MAX_TL) state.timeline = state.timeline.slice(-MAX_TL);
  }

  // 답장 대상 — null 또는 { id, who, text }. 입력창 위 미리보기 바와 sendChat이 함께 씁니다.
  var replyTarget = null;
  // 답장으로 자동 지정한 @대상 — 답장을 걸면 그 피클에게 가도록 대상 칩도 함께 잡고,
  // 취소(×)하면 잡기 전의 대상으로 되돌립니다(전송 뒤에도 되돌아갑니다).
  var replyMentionWho = '';
  var replyMentionPrev = null;
  var replyBar = $('#replyBar');
  var replyFlashTimer = null;
  var replyToastTimer = null;

  // 입력창 바로 위 미리보기 바 — 보일 때만 자리를 차지합니다(hidden).
  function renderReplyBar() {
    if (!replyBar) return;
    var on = !!replyTarget;
    replyBar.hidden = !on;
    var who = $('#replyBarWho');
    var txt = $('#replyBarText');
    if (who) who.textContent = on ? (replyTarget.who || '피클') + '에게 답장' + (replyMentionWho ? ' · @' + replyMentionWho : '') : '';
    if (txt) txt.textContent = on ? (replyTarget.text || '') : '';
    var main = $('#replyBarTarget');
    if (main) main.setAttribute('aria-label', on ? (replyTarget.who || '피클') + '에게 답장 — 원문으로 이동' : '답장 대상 원문으로 이동');
    // 미리보기 바가 뜨고 지면 피드 높이가 바뀝니다 — ↓ 버튼 노출을 다시 계산합니다.
    updateChatJump();
  }

  // 말풍선의 ↩이나 ⋯ 메뉴의 [답장]을 누를 때 — 대상만 잡아 두고 입력창으로 포커스를 보냅니다.
  // 상대 피클이면 대상 칩(@멘션)도 그 피클로 함께 잡아, 전송할 때 '@이름 ' 말머리가 붙습니다.
  function setReplyTarget(id, who, text) {
    var rep = normalizeReply({ id: id, who: who, text: text });
    if (!rep) return;
    replyTarget = rep;
    if (who !== '나' && who !== '주봇' && pickleNameById(who) && targetName !== who) {
      if (!replyMentionWho) replyMentionPrev = { name: targetName };
      replyMentionWho = who;
      setTarget(who);
    }
    renderReplyBar();
    var input = $('#chatText');
    if (input) input.focus();
  }

  function clearReplyTarget() {
    replyTarget = null;
    // 답장이 자동으로 잡았던 @대상을 되돌립니다(사용자가 그 사이 직접 바꿨으면 그대로 둡니다).
    if (replyMentionWho && replyMentionPrev && targetName === replyMentionWho) {
      setTarget(replyMentionPrev.name || '');
    }
    if (replyMentionWho) { replyMentionWho = ''; replyMentionPrev = null; }
    renderReplyBar();
  }

  // 원본 말풍선 찾기 — 목록(MAX_TL)에서 이미 트림된 오래된 메시지면 null.
  function findMessageNode(id) {
    if (!chatFeed || !id) return null;
    var rows = chatFeed.children;
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      if (r && r.classList && r.classList.contains('msg') && r.dataset && r.dataset.id === id) return r;
    }
    return null;
  }

  function flashMessage(node) {
    if (!node) return;
    node.classList.remove('is-flash');
    void node.offsetWidth;   // 애니메이션을 처음부터 다시 틀기 위한 강제 리플로
    node.classList.add('is-flash');
    clearTimeout(replyFlashTimer);
    replyFlashTimer = setTimeout(function () { node.classList.remove('is-flash'); }, 1900);
  }

  // 작은 안내 토스트 — 원본을 찾지 못했을 때만 뜹니다.
  function showChatToast(msg) {
    var t = $('#chatToast');
    if (!t) {
      t = el('div', 'chat-toast');
      t.id = 'chatToast';
      t.setAttribute('role', 'status');
      t.setAttribute('aria-live', 'polite');
      document.body.appendChild(t);
    }
    t.textContent = msg;
    t.classList.add('is-show');
    clearTimeout(replyToastTimer);
    replyToastTimer = setTimeout(function () { t.classList.remove('is-show'); }, 2400);
  }

  // 인용 박스·미리보기 바의 원문 이동 — 부드럽게 가운데로 보내고 잠깐 하이라이트합니다.
  function jumpToMessage(id) {
    var node = findMessageNode(id);
    if (!node) {
      showChatToast('원본 메시지를 찾을 수 없어요 — 오래된 메시지는 정리됩니다');
      return false;
    }
    try { node.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
    catch (e) { node.scrollIntoView(); }
    flashMessage(node);
    return true;
  }

  // 이벤트에 대한 피클의 짧은 반응 (채팅 + 말풍선)
  var REACTIONS = [
    '좋아요, 바로 반영할게요.', '확인했습니다!', '기록해 뒀어요.', '이건 제가 챙길게요.',
    '다음 안건도 볼까요?', '회의실에 공유했습니다.', '좋은 흐름이에요!'
  ];
  function react(preferredWho, context) {
    var p = preferredWho ? pickleNameById(preferredWho) : null;
    if (!p && state.pickles.length) {
      p = state.pickles[Math.floor(Math.random() * state.pickles.length)];
    }
    var who = p ? p.name : '피클';
    var tail = REACTIONS[Math.floor(Math.random() * REACTIONS.length)];
    addLine(who, (context ? context + ' — ' : '') + tail, 'pickle');
    renderChat();
  }

  function fmtDate(ts) {
    var d = new Date(ts);
    return d.getFullYear() + '.' + String(d.getMonth() + 1).padStart(2, '0') + '.' + String(d.getDate()).padStart(2, '0');
  }

  // 이름에 맞는 피클 얼굴 — 출석한 피클이면 자기 색, 아니면 기본 피클
  function chatAvatar(who) {
    if (who === '주봇') return pickleSvg(PALETTE[0], false);
    var p = pickleNameById(who);
    if (p) return pickleSvg(colorOf(p), false);
    return '<svg viewBox="0 0 100 104" aria-hidden="true" focusable="false">' +
      '<ellipse cx="22" cy="27" rx="13" ry="13" fill="#7BE0C0"/>' +
      '<ellipse cx="78" cy="27" rx="13" ry="13" fill="#7BE0C0"/>' +
      '<rect x="14" y="28" width="72" height="66" rx="31" fill="#D9FBEF" stroke="#1F8F68" stroke-width="4.5"/>' +
      '<ellipse cx="38" cy="63" rx="5.5" ry="7" fill="#2A2418"/>' +
      '<ellipse cx="62" cy="63" rx="5.5" ry="7" fill="#2A2418"/>' +
      '<path d="M44 78 q6 6.5 12 0" stroke="#2A2418" stroke-width="3" fill="none" stroke-linecap="round"/>' +
      '</svg>';
  }

  // timeline 데이터(who · text · ts · kind)를 피클 앱/카톡 스타일 말풍선으로 그립니다.
  // 우리 측(나 · 주봇)은 오른쪽, 외부 피클(모모 등)은 왼쪽으로 좌우를 교차시킵니다.
  // 오른쪽에서도 나(노란 말풍선·'나' 배지)와 주봇(파란 말풍선·이름 배지)은 색과 배지로 구분됩니다.
  //
  // ⚠️ 관제실은 에이전트가 몇 초마다 상태를 올려 원격 스냅숏이 계속 들어옵니다. 그때마다 이 함수를
  //    다시 부르면 첫 줄의 chatFeed.textContent = '' 때문에 목록 전체가 지워졌다 다시 그려져
  //    화면이 미친듯이 깜빡이고 스크롤이 튑니다. 그래서
  //      ① renderAll은 timeline(글)이 실제로 바뀐 경우에만 이 함수를 부릅니다(서명 비교).
  //      ② '작업중' ••• 말풍선은 목록을 건드리지 않는 renderTyping()이 따로 붙였다 뗍니다.
  //      ③ 위로 올려 옛 글을 읽는 중이면 다시 그린 뒤에도 읽던 위치를 지켜 줍니다.
  function renderChat() {
    // 텍스트 선택 모드에서는 목록을 다시 그리지 않습니다 — 다시 그리면 잡아 둔 선택이 풀립니다.
    // (선택을 끝내면 exitSelectMode가 renderChat을 다시 불러 새 글까지 반영합니다.)
    if (selectingId) return;
    renderCount.chat += 1;
    var items = state.timeline.slice().sort(function (a, b) { return a.ts - b.ts; });
    var wasHidden = chatFeed.hidden;
    var nearBottom = chatFeed.scrollHeight - chatFeed.scrollTop - chatFeed.clientHeight < 80;
    var keepTop = chatFeed.scrollTop;   // 위로 올려 읽는 중이면 이 위치를 되돌려 놓습니다
    var prevLast = lastChatId;          // 새 글이 도착했는지 판단할 직전 마지막 id
    chatFeed.textContent = '';
    typingNodes = [];                   // textContent='' 로 같이 지워졌으니 아래에서 다시 붙입니다
    renderSig.typing = null;

    var lastDay = '';
    items.forEach(function (m) {
      var day = fmtDate(m.ts);
      if (day !== lastDay) {
        chatFeed.appendChild(el('div', 'chat-day', day));
        lastDay = day;
      }

      var isMe = m.who === '나';
      var mine = isMe || m.who === '주봇';   // 우리 측
      var row = el('div', 'msg' + (mine ? ' is-me' : '') + (isMe ? ' is-self' : '') + (m.who === '주봇' ? ' is-jubot' : ''));
      row.dataset.id = m.id;

      var body = el('div', 'msg-body');
      if (!isMe) body.appendChild(el('span', 'msg-name', m.who));

      var line = el('div', 'msg-line');
      var bubble = el('div', 'msg-bubble');
      fillBubble(bubble, m.text);
      // 사진은 글보다 위에 — fillBubble이 글자를 새로 그린 다음에 끼워 넣습니다.
      var img = safeImage(m.image);
      if (img) {
        bubble.classList.add('has-photo');
        var shot = el('button', 'msg-photo');
        shot.type = 'button';
        shot.setAttribute('aria-label', (m.who || '피클') + '가 보낸 사진 크게 보기');
        var im = document.createElement('img');
        im.src = img;
        im.alt = '첨부 사진';
        im.loading = 'lazy';
        im.decoding = 'async';
        shot.appendChild(im);
        if (bubble.firstChild) bubble.insertBefore(shot, bubble.firstChild);
        else bubble.appendChild(shot);
      }
      bubble.title = day + ' ' + fmtTime(m.ts);

      // 답장 인용 박스 — 본문 위에 ↩ [who] + 원문 1줄. 누르면 원본 말풍선으로 이동합니다.
      var rep = normalizeReply(m.replyTo);
      if (rep) {
        var quote = el('button', 'msg-quote');
        quote.type = 'button';
        quote.dataset.replyto = rep.id;
        quote.title = '원본 메시지로 이동';
        quote.setAttribute('aria-label', (rep.who || '피클') + '에게 쓴 답장 — 원본 메시지로 이동: ' + (rep.text || ''));
        quote.appendChild(el('span', 'msg-quote-who', '↩ ' + (rep.who || '피클')));
        quote.appendChild(el('span', 'msg-quote-text', rep.text || ''));
        if (bubble.firstChild) bubble.insertBefore(quote, bubble.firstChild);
        else bubble.appendChild(quote);
      }

      var time = el('span', 'msg-time', fmtTime(m.ts));
      // 👀 수신 접수 — 받는 쪽이 이 글을 접수했으면 우리 쪽 말풍선의 시간 바로 옆에 작게 붙습니다.
      var seenBadge = mine ? buildSeenBadge(m) : null;
      // ↩ 답장 — PC는 말풍선에 마우스를 올리거나 키보드 포커스가 갈 때만, 터치 기기는 항상 보이게(CSS).
      var replyBtn = el('button', 'msg-reply-btn', '↩');
      replyBtn.type = 'button';
      replyBtn.dataset.reply = m.id;
      replyBtn.title = (isMe ? '내' : (m.who || '피클')) + ' 메시지에 답장';
      replyBtn.setAttribute('aria-label', (isMe ? '내' : (m.who || '피클')) + ' 메시지에 답장');
      // ⋯ 말풍선 메뉴 — 길게 누르기와 같은 메뉴(답장 · 전체 복사 · 텍스트 선택)를 엽니다.
      //   말풍선 바깥에 두어 글자를 드래그로 선택할 때는 끼어들지 않고, 버튼 자신은 선택 범위에 들어가지 않습니다.
      var menuBtn = el('button', 'msg-menu-btn', '⋯');
      menuBtn.type = 'button';
      menuBtn.dataset.menuFor = m.id;
      menuBtn.setAttribute('aria-haspopup', 'true');
      menuBtn.title = '말풍선 메뉴 — 답장 · 전체 복사 · 텍스트 선택';
      menuBtn.setAttribute('aria-label', (isMe ? '내' : (m.who || '피클')) + ' 메시지 메뉴 열기');
      if (mine) {
        line.appendChild(time);
        if (seenBadge) line.appendChild(seenBadge);
        line.appendChild(menuBtn);
        line.appendChild(replyBtn);
        line.appendChild(bubble);
      } else {
        line.appendChild(bubble);
        line.appendChild(replyBtn);
        line.appendChild(menuBtn);
        line.appendChild(time);
      }
      body.appendChild(line);

      var av = el('span', 'msg-av' + (isMe ? ' msg-av-me' : ''));
      if (isMe) av.textContent = '나';
      else av.innerHTML = chatAvatar(m.who);
      av.setAttribute('aria-hidden', 'true');

      row.appendChild(av);
      row.appendChild(body);
      chatFeed.appendChild(row);
    });

    var last = items.length ? items[items.length - 1].id : null;

    // 목록 뒤에 '작업중' ••• 말풍선을 다시 붙입니다(목록 노드는 그대로 둡니다).
    renderTyping();

    if (chatFeed.hidden) { lastChatId = last; renderSig.chat = chatSignature(); updateChatJump(); return; }
    // 맨 아래를 보고 있었거나(근처 80px) 처음 화면에 나타났을 때만 맨 아래로 따라갑니다.
    // 위로 올려 옛 글을 읽는 중이면 새 글이 와도 읽던 위치를 그대로 지킵니다(맨 아래로 튀지 않게).
    if (wasHidden || nearBottom) chatFeed.scrollTop = chatFeed.scrollHeight;
    else chatFeed.scrollTop = keepTop;
    // 위로 올려 읽는 사이 새 글이 쌓였으면 ↓ 버튼에 '새 글' 배지를 붙입니다.
    if (last && prevLast && last !== prevLast && !nearBottom && !wasHidden) newBelow = true;
    lastChatId = last;
    renderSig.chat = chatSignature();
    updateChatJump();
  }

  // '작업중' ••• 말풍선 — 채팅 목록(renderChat)과 분리해, pickles 상태만 바뀔 때는
  // 이 노드들만 붙였다 떼어 목록·스크롤에 전혀 손대지 않습니다.
  function buildTypingRow(p) {
    var row = el('div', 'msg msg-typing');
    row.setAttribute('aria-label', p.name + ' 작업 중');

    var body = el('div', 'msg-body');
    body.appendChild(el('span', 'msg-name', p.name));

    var line = el('div', 'msg-line');
    var bubble = el('div', 'msg-bubble typing-bubble');
    var dots = el('span', 'typing-dots');
    dots.setAttribute('aria-hidden', 'true');
    dots.appendChild(el('i'));
    dots.appendChild(el('i'));
    dots.appendChild(el('i'));
    bubble.appendChild(dots);
    bubble.appendChild(el('span', 'typing-text',
      p.name + (p.role ? ' · ' + p.role : '이(가)') + ' 처리 중…'));
    line.appendChild(bubble);
    body.appendChild(line);

    var av = el('span', 'msg-av');
    av.innerHTML = chatAvatar(p.name);
    av.setAttribute('aria-hidden', 'true');

    row.appendChild(av);
    row.appendChild(body);
    return row;
  }

  // 채팅 목록·'작업중' 표시 중 하나라도 있으면 피드를 보여 주고, 둘 다 없으면 빈 안내를 띄웁니다.
  function updateChatVisibility() {
    var hasAny = state.timeline.length > 0 || typingNodes.length > 0;
    chatEmpty.hidden = hasAny;
    chatFeed.hidden = !hasAny;
    // 피드를 숨기면 ↓ 버튼도 함께 숨깁니다(피드가 없으면 스크롤할 것도 없습니다).
    if (chatWrap) chatWrap.hidden = !hasAny;
    chatCount.textContent = state.timeline.length;
    updateChatJump();
  }

  function renderTyping() {
    var sig = typingSignature();
    if (sig === renderSig.typing) { updateChatVisibility(); return; }
    renderCount.typing += 1;
    renderSig.typing = sig;
    var wasHidden = chatFeed.hidden;
    var nearBottom = chatFeed.scrollHeight - chatFeed.scrollTop - chatFeed.clientHeight < 80;
    typingNodes.forEach(function (n) { if (n.parentNode) n.parentNode.removeChild(n); });
    typingNodes = [];
    state.pickles.forEach(function (p) {
      if (p.status !== 'working') return;
      var row = buildTypingRow(p);
      chatFeed.appendChild(row);
      typingNodes.push(row);
    });
    updateChatVisibility();
    // 목록을 다시 그리지 않았으므로, 보고 있던 위치가 맨 아래 근처일 때만 따라 내려갑니다.
    if (!chatFeed.hidden && (wasHidden || nearBottom)) chatFeed.scrollTop = chatFeed.scrollHeight;
    updateChatJump();   // '작업중' 줄이 붙거나 빠지면 피드 높이가 바뀝니다
  }

  /* ---------------------- 맨 아래로 스크롤 (↓ 버튼) ---------------------- */

  // 위로 올려 옛 글을 읽을 때만(맨 아래에서 80px 넘게 떨어진 상태) 피드 오른쪽 아래에 ↓ 버튼이 뜹니다.
  // 누르면 맨 아래로 부드럽게 내려가고, 올려 읽는 사이 새 글이 쌓였으면 버튼에 '새 글' 배지가 붙습니다.
  var chatWrap = $('#chatFeedWrap');
  var btnJump = $('#btnJumpBottom');
  var jumpNew = $('#chatJumpNew');
  var JUMP_GAP = 80;        // 맨 아래에서 이만큼(px) 떨어지면 버튼을 띄웁니다
  var newBelow = false;     // 위로 올려 읽는 사이 새 글이 도착했는지
  var jumping = false;      // ↓로 내려가는 중 — 도착 전까지 버튼을 다시 띄우지 않습니다

  // 맨 아래에서 얼마나 떨어져 있는지(px) — 스크롤할 내용이 없으면 0.
  function feedGapBottom() {
    if (!chatFeed) return 0;
    return chatFeed.scrollHeight - chatFeed.scrollTop - chatFeed.clientHeight;
  }

  // 버튼 노출·배지 상태를 실제 스크롤 위치에서 다시 계산합니다.
  // (스크롤·새 메시지·창 크기/키보드 변화·탭 전환 등 높이가 바뀌는 모든 곳에서 부릅니다.)
  function updateChatJump() {
    if (!chatFeed || !btnJump) return;
    var gap = feedGapBottom();
    var canScroll = chatFeed.scrollHeight - chatFeed.clientHeight > 4;
    // 맨 아래 근처로 돌아오면 '새 글' 배지는 지웁니다.
    if (gap <= JUMP_GAP) newBelow = false;
    // ↓로 내려가는 중에는 정말 맨 아래에 닿았을 때만 풉니다(도중에 높이가 늘어도 끝까지 내려가게).
    if (gap <= 8) jumping = false;
    var show = !chatFeed.hidden && canScroll && gap > JUMP_GAP && !jumping;
    btnJump.hidden = !show;
    if (jumpNew) jumpNew.hidden = !(show && newBelow);
    // 위로 올려 읽는 중 새 글이 아래에 쌓였으면 '새 글'을 함께 읽어 줍니다(시각 배지 + 스크린리더 문구).
    btnJump.setAttribute('aria-label', (show && newBelow) ? '맨 아래로 이동 — 새 글 있음' : '맨 아래로 이동');
  }

  // 사용자가 직접 스크롤·터치하면 자동 도착은 그만둡니다.
  function cancelJump() {
    if (!jumping) return;
    jumping = false;
    updateChatJump();
  }

  function jumpToBottom() {
    if (!chatFeed) return;
    jumping = true;
    newBelow = false;
    if (btnJump) btnJump.hidden = true;   // 누른 즉시 숨기고, 도착한 뒤 실제 위치로 다시 판단합니다
    var reduce = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    try {
      chatFeed.scrollTo({ top: chatFeed.scrollHeight, behavior: reduce ? 'auto' : 'smooth' });
    } catch (e) {
      chatFeed.scrollTop = chatFeed.scrollHeight;
    }
    setTimeout(updateChatJump, 80);
    // 내려가는 사이 새 글이 와서 높이가 늘거나 부드러운 스크롤이 중간에 끊기면 도착 전에 멀줄 수 있습니다.
    // 그때는 맨 아래로 마저 맞춰 '눌렀는데 맨 아래가 아닌' 상태를 남기지 않습니다.
    setTimeout(function () {
      if (!jumping || !chatFeed) return;
      chatFeed.scrollTop = chatFeed.scrollHeight;
      jumping = false;
      newBelow = false;
      updateChatJump();
    }, 800);
  }

  if (btnJump) btnJump.addEventListener('click', jumpToBottom);
  if (chatFeed) {
    chatFeed.addEventListener('scroll', function () {
      if (jumping && feedGapBottom() <= 8) { jumping = false; newBelow = false; }
      updateChatJump();
    }, { passive: true });
    ['wheel', 'touchstart'].forEach(function (ev) {
      chatFeed.addEventListener(ev, cancelJump, { passive: true });
    });
  }
  window.addEventListener('orientationchange', function () { setTimeout(updateChatJump, 120); });

  // 창 크기가 바뀌면 resize 이벤트가 레이아웃 갱신 전에 오는 경우가 있어(피드 높이가 아직 옛 값),
  // 한 박자 뒤 한 번 더 재고, 피드 높이 변화는 ResizeObserver로도 잡습니다.
  var jumpLater = null;
  function updateChatJumpSoon() {
    updateChatJump();
    clearTimeout(jumpLater);
    jumpLater = setTimeout(updateChatJump, 160);
  }
  window.addEventListener('resize', updateChatJumpSoon);
  if (chatFeed && typeof ResizeObserver === 'function') {
    try {
      new ResizeObserver(function () { updateChatJump(); }).observe(chatFeed);
    } catch (e) { /* 미지원 브라우저는 resize·각 호출부 갱신으로 충분합니다 */ }
  }

  /* ------------------------------ 채팅 입력창 (여러 줄) ------------------------------ */

  // 한 줄 높이에서 시작해 입력한 줄 수만큼 늘어나고(최대 5줄 · 약 120px), 그보다 길면 입력창 안에서 스크롤됩니다.
  var CHAT_MAX_H = 120;
  function autoResize() {
    var input = $('#chatText');
    if (!input || input.tagName !== 'TEXTAREA') return;
    input.style.height = 'auto';
    // 테두리 두께는 scrollHeight에 들어 있지 않아 따로 더해 줍니다(border-box).
    var border = Math.max(0, input.offsetHeight - input.clientHeight);
    var h = input.scrollHeight + border;
    // 화면이 숨겨져 있으면 높이를 재지 못합니다 — 그때는 CSS 기본(한 줄) 높이로 둡니다.
    if (input.scrollHeight <= 0) { input.style.height = ''; input.style.overflowY = 'hidden'; return; }
    input.style.height = Math.min(h, CHAT_MAX_H) + 'px';
    input.style.overflowY = h > CHAT_MAX_H + 1 ? 'auto' : 'hidden';
    // 입력창이 여러 줄로 늘어나면 피드 높이가 줄어듭니다 — ↓ 버튼 노출을 다시 계산합니다.
    updateChatJump();
  }

  // 터치가 주 입력인 기기(휴대폰·태블릿)인지 봅니다.
  // 이런 기기에서는 Enter가 곧 줄바꿈이어야 하고(카톡·피클 채팅과 동일), 전송은 화면의 전송 버튼으로만 합니다.
  var touchPrimaryCached = null;
  function isTouchPrimary() {
    if (touchPrimaryCached !== null) return touchPrimaryCached;
    var coarse = false;
    try { coarse = !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches); } catch (e) { coarse = false; }
    var touch = (navigator.maxTouchPoints || 0) > 0 || 'ontouchstart' in window;
    var mobileUa = /Android|iPhone|iPad|iPod|Mobile|Tablet/i.test(String(navigator.userAgent || ''));
    touchPrimaryCached = coarse || (touch && mobileUa);
    return touchPrimaryCached;
  }

  // 전송 후에는 다시 한 줄 높이로 되돌립니다.
  function resetComposerHeight() {
    var input = $('#chatText');
    if (!input || input.tagName !== 'TEXTAREA') return;
    input.style.height = 'auto';
    input.style.overflowY = 'hidden';
    autoResize();
  }

  /* ------------------------------ 사진 첨부 (선택 · 붙여넣기) ------------------------------ */

  // 브라우저 Canvas로 최대 폭 960px JPEG(품질 0.72)로 줄입니다 — 휴대폰 원본 그대로보다 가볍게.
  var PHOTO_MAX_W = 960;
  var PHOTO_QUALITY = 0.72;
  var PHOTO_HARD_MAX = 360000;   // data URL 길이 상한(규칙 400,000자보다 약간 안쪽)

  function canvasToJpeg(src, maxW, quality) {
    return new Promise(function (resolve, reject) {
      var im = new Image();
      im.onload = function () {
        try {
          var w = im.naturalWidth || im.width;
          var h = im.naturalHeight || im.height;
          if (!w || !h) { reject(new Error('empty image')); return; }
          var scale = Math.min(1, maxW / w);
          var cw = Math.max(1, Math.round(w * scale));
          var ch = Math.max(1, Math.round(h * scale));
          var cv = document.createElement('canvas');
          cv.width = cw;
          cv.height = ch;
          var ctx = cv.getContext('2d');
          // 투명 PNG를 JPEG로 바꿀 때 검게 변하지 않도록 흰 바탕을 먼저 깝니다.
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, cw, ch);
          ctx.drawImage(im, 0, 0, cw, ch);
          resolve(cv.toDataURL('image/jpeg', quality));
        } catch (e) { reject(e); }
      };
      im.onerror = function () { reject(new Error('decode failed')); };
      im.src = src;
    });
  }

  // 품질·폭을 순차로 줄여 가며 규칙 상한 안으로 넣습니다.
  async function compressPhoto(file) {
    var src = await new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(String(reader.result || '')); };
      reader.onerror = function () { reject(new Error('read failed')); };
      reader.readAsDataURL(file);
    });
    var out = await canvasToJpeg(src, PHOTO_MAX_W, PHOTO_QUALITY);
    if (out.length <= PHOTO_HARD_MAX) return out;
    out = await canvasToJpeg(src, 720, 0.6);
    if (out.length <= PHOTO_HARD_MAX) return out;
    return canvasToJpeg(src, 560, 0.5);
  }

  var pendingImage = '';
  var pendingImageName = '';

  function setPendingImage(dataUrl, label) {
    pendingImage = safeImage(dataUrl) || '';
    pendingImageName = pendingImage ? String(label || '사진') : '';
    var chip = $('#photoChip');
    var img = $('#photoChipImg');
    var txt = $('#photoChipText');
    if (img) { if (pendingImage) img.src = pendingImage; else img.removeAttribute('src'); }
    if (txt) txt.textContent = pendingImage ? (pendingImageName || '사진') + ' 첨부됨' : '';
    if (chip) chip.hidden = !pendingImage;
    // 사진 미리보기 칩이 뜨고 지면 피드 높이가 바뀝니다 — ↓ 버튼 노출을 다시 계산합니다.
    updateChatJump();
  }

  function attachPhoto(file) {
    if (!file) return;
    if (file.type && file.type.indexOf('image/') !== 0) return;
    compressPhoto(file).then(function (dataUrl) {
      setPendingImage(dataUrl, file.name || '사진');
      var input = $('#chatText');
      if (input) input.focus();
    }).catch(function () { /* 읽지 못한 파일은 조용히 무시 */ });
  }

  var composerWired = false;
  function wireComposer() {
    var input = $('#chatText');
    if (!input || composerWired) return;
    composerWired = true;
    var composing = false;
    var composedAt = 0;
    input.addEventListener('input', autoResize);
    input.addEventListener('compositionstart', function () { composing = true; });
    input.addEventListener('compositionend', function () { composing = false; composedAt = Date.now(); });
    // PC: Enter는 전송, Shift+Enter는 줄바꿈. 터치 기기: Enter는 줄바꿈(전송은 전송 버튼으로만).
    // 한글 입력기(IME)가 조합을 마무리하는 Enter(조합 중 · keyCode 229)로는 절대 전송하지 않습니다.
    input.addEventListener('keydown', function (e) {
      // @ 멘션 팝업이 떠 있으면 ↑↓·Enter/Tab·Esc를 그 팝업이 먼저 처리합니다(Enter가 전송으로 새지 않게).
      if (typeof Mention !== 'undefined' && Mention.handleKey(e)) return;
      if (e.key !== 'Enter' || e.shiftKey) return;
      if (e.isComposing || e.keyCode === 229 || composing || Date.now() - composedAt < 40) return;
      // 터치 기기(휴대폰·태블릿)에서는 Enter가 줄바꿈입니다 — 기본 동작을 막지 않고 그대로 둡니다.
      // (autoResize는 input 이벤트로 늘어납니다. 전송은 전송 버튼만.)
      if (isTouchPrimary()) return;
      // 글자 수 상한을 넘은 채로 Enter를 치면 잘리지 않게 먼저 막고 알려 줍니다.
      if (input.value.length > MAX_CHAT_TEXT) return;
      e.preventDefault();
      if (!input.value.trim() && !pendingImage) return;
      sendChat();
    });

    // 클립보드에 이미지가 있으면 가로채 첨부합니다(스크린샷 복사 → 붙여넣기).
    input.addEventListener('paste', function (e) {
      var cd = e.clipboardData;
      if (!cd || !cd.items) return;
      for (var i = 0; i < cd.items.length; i++) {
        var it = cd.items[i];
        if (it && it.kind === 'file' && it.type && it.type.indexOf('image/') === 0) {
          e.preventDefault();
          attachPhoto(it.getAsFile());
          return;
        }
      }
    });
    // 터치 기기의 가상 키보드에는 '전송' 대신 '줄바꿈' 키가 맞습니다(안내문도 위에서 그에 맞게 바뀝니다).
    if (isTouchPrimary()) { try { input.setAttribute('enterkeyhint', 'enter'); } catch (e) {} }
    autoResize();
  }
  wireComposer();

  /* ------------------------------ @ 멘션 자동완성 ------------------------------ */

  // 텔레그램처럼 입력창에 @ 또는 @검색어를 치면 방 참여자(피클) 목록이 입력창 바로 위에 뜹니다.
  // 터치(탭)와 키보드(↑↓ 이동 · Enter/Tab 선택 · Esc 닫기) 모두 지원합니다.
  var Mention = (function () {
    var pop = $('#mentionPop');
    var items = [];
    var active = 0;
    var tokenStart = -1;
    var tokenEnd = -1;
    var opened = false;
    var touchedAt = 0;
    var lastTokenStart = -1;

    function input() { return $('#chatText'); }

    function hide() {
      opened = false;
      items = [];
      tokenStart = -1;
      tokenEnd = -1;
      if (pop) { pop.hidden = true; pop.textContent = ''; }
    }

    // 커서 앞의 '@검색어'를 찾습니다. 단어 안의 @(이메일 등)은 건드리지 않습니다.
    function tokenAt(node) {
      var pos = typeof node.selectionStart === 'number' ? node.selectionStart : -1;
      if (pos < 0) return null;
      var before = String(node.value || '').slice(0, pos);
      var at = before.lastIndexOf('@');
      if (at < 0) return null;
      if (at > 0 && !/\s/.test(before.charAt(at - 1))) return null;
      var q = before.slice(at + 1);
      if (/[\s@]/.test(q) || q.length > 20) return null;
      return { start: at, end: pos, query: q };
    }

    // 앞에서 시작하는 이름을 먼저, 그다음 이름 중간에 포함된 것을 보입니다.
    function matches(query) {
      var q = String(query || '').toLowerCase();
      var starts = [];
      var contains = [];
      orderedPickles().forEach(function (p) {
        if (!p || !p.name) return;
        var low = String(p.name).toLowerCase();
        if (!q || low.indexOf(q) === 0) starts.push(p);
        else if (low.indexOf(q) > 0) contains.push(p);
      });
      return starts.concat(contains).slice(0, 8);
    }

    function paint() {
      if (!pop) return;
      pop.textContent = '';
      items.forEach(function (p, i) {
        var b = el('button', 'mention-item' + (i === active ? ' is-active' : ''), '');
        b.type = 'button';
        b.dataset.name = p.name;
        b.setAttribute('role', 'option');
        b.setAttribute('aria-selected', i === active ? 'true' : 'false');
        var dot = el('span', 'mention-dot', '');
        dot.style.background = statusColor(p.status);
        dot.style.boxShadow = '0 0 0 1.5px ' + colorOf(p).ear;
        b.appendChild(dot);
        b.appendChild(el('span', 'mention-name', '@' + p.name));
        b.appendChild(el('span', 'mention-role', p.role || statusLabel(p.status)));
        pop.appendChild(b);
      });
    }

    // 키보드로 옮긴 항목이 목록 밖이면 보이게 맞춥니다.
    function scrollActive() {
      if (!pop) return;
      var n = pop.children[active];
      if (!n) return;
      var top = n.offsetTop;
      var bottom = top + n.offsetHeight;
      if (top < pop.scrollTop) pop.scrollTop = top - 4;
      else if (bottom > pop.scrollTop + pop.clientHeight) pop.scrollTop = bottom - pop.clientHeight + 4;
    }

    function update() {
      var node = input();
      if (!node || !pop) return;
      if (document.activeElement !== node) { hide(); return; }
      var tok = tokenAt(node);
      if (!tok) { hide(); return; }
      var found = matches(tok.query);
      if (!found.length) { hide(); return; }
      tokenStart = tok.start;
      tokenEnd = tok.end;
      items = found;
      // 새 '@'를 치면 항상 첫 항목부터 골라지게 합니다(직접 타이핑한 검색어가 바뀔 때만 유지).
      if (tok.start !== lastTokenStart) active = 0;
      lastTokenStart = tok.start;
      if (active >= items.length) active = 0;
      opened = true;
      pop.hidden = false;
      paint();
      scrollActive();
    }

    function choose(idx) {
      var node = input();
      var p = items[idx];
      if (!node || !p || tokenStart < 0) return;
      var v = String(node.value || '');
      var insert = '@' + p.name + ' ';
      var before = v.slice(0, tokenStart);
      var after = v.slice(tokenEnd);
      node.value = before + insert + after;
      var caret = before.length + insert.length;
      try { node.setSelectionRange(caret, caret); } catch (e) {}
      hide();
      autoResize();
      try { node.focus(); } catch (e) {}
    }

    // 키보드 — 팝업이 떠 있을 때만 가로챕니다.
    function handleKey(e) {
      if (!opened || !items.length) return false;
      // 한글 입력기(IME)가 조합 중인 키(방향키로 후보 고르기 포함)는 건드리지 않습니다.
      if (e.isComposing || e.keyCode === 229) return false;
      var key = e.key;
      if (key === 'Escape') { e.preventDefault(); hide(); return true; }
      if (key === 'ArrowDown' || key === 'ArrowUp') {
        e.preventDefault();
        var step = key === 'ArrowDown' ? 1 : items.length - 1;
        active = (active + step) % items.length;
        paint();
        scrollActive();
        return true;
      }
      if (key === 'Enter' || key === 'Tab') {
        e.preventDefault();
        choose(active);
        return true;
      }
      return false;
    }

    // 터치·마우스 — 포인터가 내려오는 순간 선택하고 기본 동작(포커스 이동)을 막아,
    // iOS에서 키보드가 내려가며 팝업이 사라지기 전에 입력이 끝나게 합니다.
    function pick(ev) {
      var n = ev.target;
      while (n && n !== pop && !(n.classList && n.classList.contains('mention-item'))) n = n.parentNode;
      if (!n || n === pop) return;
      ev.preventDefault();
      touchedAt = Date.now();
      var idx = -1;
      for (var i = 0; i < items.length; i++) { if (items[i].name === n.dataset.name) { idx = i; break; } }
      if (idx >= 0) choose(idx);
    }

    if (pop) {
      pop.addEventListener('pointerdown', pick);
      pop.addEventListener('touchstart', pick, { passive: false });
      pop.addEventListener('click', function (ev) {
        if (Date.now() - touchedAt < 700) { ev.preventDefault(); return; }   // pointerdown과 중복 처리 방지
        pick(ev);
      });
    }

    (function wire() {
      var node = input();
      if (!node) return;
      node.addEventListener('input', update);
      node.addEventListener('click', update);
      node.addEventListener('keyup', function (e) {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === 'Escape') return;
        update();
      });
      node.addEventListener('blur', function () {
        // 탭 선택은 pointerdown에서 기본 동작을 막아 포커스를 지킵니다 — 정말 벗어날 때만 닫습니다.
        setTimeout(function () {
          if (document.activeElement !== node) hide();
        }, 150);
      });
    })();

    return {
      isOpen: function () { return opened; },
      handleKey: handleKey,
      update: update,
      close: hide,
      // 검증용 — 지금 팝업에 보이는 이름 목록(비밀값 없음)
      state: function () {
        return {
          open: opened,
          count: items.length,
          active: active,
          names: items.map(function (p) { return p.name; })
        };
      }
    };
  })();

  (function wirePhoto() {
    var btn = $('#btnPhoto');
    var picker = $('#chatPhotoInput');
    var remove = $('#photoChipRemove');
    if (btn && picker) {
      btn.addEventListener('click', function () { picker.click(); });
      picker.addEventListener('change', function () {
        var f = picker.files && picker.files[0];
        if (f) attachPhoto(f);
        try { picker.value = ''; } catch (e) {}
      });
    }
    if (remove) {
      remove.addEventListener('click', function () {
        setPendingImage('', '');
        var input = $('#chatText');
        if (input) input.focus();
      });
    }
  })();

  // 전송 — <form> submit 대신 버튼 click과 Enter 키가 이 함수를 직접 부릅니다.
  // (iOS가 키보드 위에 ^ v ✓ 폼 이동 바를 띄우지 않도록 입력 영역을 form 밖에 둔 구조에 맞춤)
  function sendChat() {
    var input = $('#chatText');
    if (!input) return;
    // 텍스트 선택 모드에 있었으면 선택을 끝내고 보냅니다(보낸 글이 바로 보이게).
    if (inSelectMode()) exitSelectMode();
    var text = input.value.trim();
    var image = pendingImage;
    if (!text && !image) { input.focus(); return; }
    if (text.length > MAX_CHAT_TEXT) text = text.slice(0, MAX_CHAT_TEXT);
    // 사진만 보낼 때도 RTDB 규칙(text 필수)을 통과하도록 안내 문구를 넣습니다.
    // 답장 대상이 잡혀 있으면 이번 메시지에 인용 정보(replyTo)를 함께 저장합니다.
    // 본문(text)은 기존 규칙(MAX_CHAT_TEXT·@말머리) 그대로라 옛 클라이언트·에이전트도 정상 수신합니다.
    addLine('나', withTarget(text || '📷 사진'), 'note', image, replyTarget);
    input.value = '';
    if (typeof Mention !== 'undefined') Mention.close();
    setPendingImage('', '');
    resetComposerHeight();
    clearReplyTarget();
    save();
    renderChat();
    if (chatFeed) chatFeed.scrollTop = chatFeed.scrollHeight;
    input.focus();
  }

  (function wireSend() {
    var btn = $('#btnChatSend');
    if (btn) {
      btn.addEventListener('click', function (e) {
        e.preventDefault();
        sendChat();
      });
    }
  })();

  /* ------------------------------ 답장 선택 · 취소 배선 ------------------------------ */

  // 말풍선의 ↩(답장 선택)와 인용 박스(원본 이동)는 목록을 다시 그려도 그대로 동작하도록 위임으로 받습니다.
  (function wireReply() {
    renderReplyBar();

    if (chatFeed) {
      chatFeed.addEventListener('click', function (e) {
        var n = e.target;
        while (n && n !== chatFeed && !(n.classList && (n.classList.contains('msg-reply-btn') || n.classList.contains('msg-quote')))) n = n.parentNode;
        if (!n || n === chatFeed) return;

        if (n.classList.contains('msg-reply-btn')) {
          e.preventDefault();
          var id = n.dataset.reply || '';
          var m = null;
          for (var i = 0; i < state.timeline.length; i++) {
            if (state.timeline[i].id === id) { m = state.timeline[i]; break; }
          }
          if (!m) return;
          setReplyTarget(m.id, m.who, m.text);
          return;
        }

        e.preventDefault();
        jumpToMessage(n.dataset.replyto || '');
      });
    }

    var cancel = $('#replyBarCancel');
    if (cancel) {
      cancel.addEventListener('click', function () {
        clearReplyTarget();
        var input = $('#chatText');
        if (input) input.focus();
      });
    }

    var main = $('#replyBarTarget');
    if (main) {
      main.addEventListener('click', function () {
        if (replyTarget) jumpToMessage(replyTarget.id);
      });
    }

    // Esc — @멘션 팝업이 열려 있으면 그 팝업이 먼저 닫고(기본 동작 차단), 사진 확대 보기 중이면 그 창이 먼저 닫힙니다.
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      var modal = $('#imgModal');
      if (modal && !modal.hidden) return;
      if (!replyTarget) return;
      clearReplyTarget();
    });
  })();

  /* ------------------------------ 말풍선 메뉴 (길게 누르기 · ⋯ · 우클릭) ------------------------------ */

  // 카톡·피클 앱처럼 말풍선을 약 450ms 길게 누르거나, 말풍선 옆 ⋯(데스크톱은 우클릭)을 누르면
  // [답장] · [전체 복사] · [텍스트 선택] 메뉴가 열립니다.
  //  · 길게 누르기는 touchstart 뒤 450ms 타이머로 판정하고, 손가락이 10px 넘게 움직이면(스크롤) 취소합니다.
  //  · 메뉴가 뜬 터치의 touchend에서는 기본 동작을 막아, 뒤따르는 탭(클릭)이 말풍선에 닿지 않게 합니다.
  var msgMenu = $('#msgMenu');
  var msgMenuCard = msgMenu ? $('.msg-menu-card', msgMenu) : null;
  var msgMenuId = '';         // 메뉴가 가리키는 메시지 id
  var msgMenuRow = null;      // 메뉴를 연 행(목록이 다시 그려지면 끊길 수 있어 id로 찾는 것이 기준)
  var msgMenuTrigger = null;  // 포커스를 돌려줄 ⋯ 버튼
  var LP_MS = 450;            // 길게 누르기 판정 시간
  var LP_SLOP = 10;           // 스크롤로 볼 손가락 움직임 허용치(px)
  var lp = { timer: 0, x: 0, y: 0, row: null, fired: false };

  function closestMsgRow(node) {
    var n = node;
    while (n && n !== chatFeed && n.nodeType === 1) {
      if (n.classList && n.classList.contains('msg')) return n;
      n = n.parentNode;
    }
    return null;
  }

  function hasAncestor(node, sel) {
    var n = node;
    while (n && n !== chatFeed && n.nodeType === 1) {
      if (n.matches && n.matches(sel)) return true;
      n = n.parentNode;
    }
    return false;
  }

  function messageById(id) {
    if (!id) return null;
    for (var i = 0; i < state.timeline.length; i++) {
      if (state.timeline[i].id === id) return state.timeline[i];
    }
    return null;
  }

  function menuIsOpen() { return !!(msgMenu && !msgMenu.hidden); }

  // 길게 누르기 타이머를 접습니다(스크롤·취소·메뉴 열기 직전).
  function lpStop() {
    if (lp.timer) { clearTimeout(lp.timer); lp.timer = 0; }
    lp.row = null;
  }

  // 메뉴 위치 — 좁은 화면·터치 기기는 CSS가 만드는 바텀시트, 데스크톱은 말풍선 옆 팝업입니다.
  function placeMsgMenu(row) {
    if (!msgMenu || !msgMenuCard) return;
    var sheet = false;
    try { sheet = window.matchMedia('(max-width: 640px), (hover: none)').matches; } catch (e) { sheet = false; }
    msgMenu.dataset.mode = sheet ? 'sheet' : 'popup';
    if (sheet) {
      msgMenuCard.style.removeProperty('--mx');
      msgMenuCard.style.removeProperty('--my');
      return;
    }
    var anchor = (row && row.querySelector('.msg-menu-btn')) || (row && row.querySelector('.msg-bubble')) || row;
    if (!anchor) return;
    var r = anchor.getBoundingClientRect();
    var pad = 10;
    var cw = msgMenuCard.offsetWidth || 252;
    var ch = msgMenuCard.offsetHeight || 220;
    var x = r.right - cw;
    if (x < pad) x = pad;
    if (x + cw > window.innerWidth - pad) x = Math.max(pad, window.innerWidth - pad - cw);
    var y = r.top - ch - 8;
    if (y < pad) y = r.bottom + 8;
    if (y + ch > window.innerHeight - pad) y = Math.max(pad, window.innerHeight - pad - ch);
    msgMenuCard.style.setProperty('--mx', Math.round(x) + 'px');
    msgMenuCard.style.setProperty('--my', Math.round(y) + 'px');
  }

  function openMsgMenu(row, opts) {
    opts = opts || {};
    if (!msgMenu || !row) return;
    var m = messageById(row.dataset.id);
    if (!m) return;
    lpStop();
    msgMenuId = m.id;
    msgMenuRow = row;
    msgMenuTrigger = opts.trigger || null;
    $('#msgMenuWho').textContent = m.who || '피클';
    $('#msgMenuTime').textContent = fmtDate(m.ts) === fmtDate(Date.now())
      ? fmtTime(m.ts) : fmtDate(m.ts) + ' ' + fmtTime(m.ts);
    $('#msgMenuSnippet').textContent = replySnippet(m.text) || '📷 사진';
    msgMenu.hidden = false;
    placeMsgMenu(row);
    requestAnimationFrame(function () { msgMenu.classList.add('is-open'); });
    // 길게 누르기·⋯로 열었으면 브라우저가 잡아 둔 글자 선택을 정리합니다(우클릭은 그대로 둡니다).
    if (opts.kind !== 'context') {
      var sel = window.getSelection();
      if (sel) sel.removeAllRanges();
    }
    var first = msgMenu.querySelector('.msg-menu-item');
    // 키보드·마우스로 연 경우에만 첫 항목에 포커스를 줍니다(터치로 열면 초점 테두리가 보기 싫습니다).
    if (first && (opts.kind === 'context' || (opts.trigger && !isTouchPrimary()))) {
      try { first.focus({ preventScroll: true }); } catch (e) { first.focus(); }
    }
  }

  function closeMsgMenu(backFocus) {
    if (!msgMenu || msgMenu.hidden) { msgMenuId = ''; msgMenuRow = null; msgMenuTrigger = null; return; }
    msgMenu.classList.remove('is-open');
    msgMenu.hidden = true;
    if (msgMenuCard) {
      msgMenuCard.style.removeProperty('--mx');
      msgMenuCard.style.removeProperty('--my');
    }
    var back = msgMenuTrigger;
    msgMenuId = '';
    msgMenuRow = null;
    msgMenuTrigger = null;
    if (backFocus && back && back.focus && back.isConnected) {
      try { back.focus({ preventScroll: true }); } catch (e) { /* 무시 */ }
    }
  }

  // 메뉴의 [전체 복사] — 말풍선 전체 글자를 한 번에 복사하고 토스트로 알립니다.
  // 막혔을 때(비보안 주소·클립보드 거부)는 그 말풍선의 텍스트 선택 모드로 넘겨 직접 긁어가게 합니다.
  function copyBubbleText(m) {
    var text = m ? String(m.text || '') : '';
    if (!text) { showChatToast('복사할 글자가 없어요'); return; }
    copyText(text, function (ok) {
      if (ok) { showChatToast('복사됨 ✓'); return; }
      var row = findMessageNode(m.id);
      if (row) {
        enterSelectMode(row);   // 안내 토스트가 바뀌므로 아래에서 다시 알립니다
        showChatToast('복사가 막혔어요 — 고른 뒤 [선택 복사]를 눌러 주세요');
        return;
      }
      showChatToast('복사가 막혔어요 — 길게 눌러 직접 복사해 주세요');
    });
  }

  /* ------------------------------ 텍스트 선택 모드 ------------------------------ */

  // 말풍선 하나만 글자를 고를 수 있게 — 나머지는 흐리게, 이 말풍선은 iOS 선택 핸들까지 쓰게 합니다.
  // 선택 모드 동안에는 목록을 다시 그리지 않아(renderChat 첫 줄) 고른 범위가 풀리지 않습니다.
  var selectBar = $('#selectBar');
  var selectingId = '';
  var selectingRow = null;

  function inSelectMode() { return !!selectingId; }

  function enterSelectMode(row) {
    if (!row) return;
    var id = row.dataset.id || '';
    if (!messageById(id) && !row.classList.contains('msg')) return;
    if (selectingId) exitSelectMode(true);
    var node = findMessageNode(id) || row;
    selectingId = id;
    selectingRow = node;
    node.classList.add('is-selecting');
    document.body.classList.add('is-text-select');
    if (selectBar) selectBar.hidden = false;
    var bubble = node.querySelector('.msg-bubble');
    if (bubble) {
      // 말풍선 글자만 범위로 잡아 둡니다(iOS는 이 위에서 길게 눌러 핸들을 잡을 수 있습니다).
      try {
        var range = document.createRange();
        range.selectNodeContents(bubble);
        var sel = window.getSelection();
        if (sel) { sel.removeAllRanges(); sel.addRange(range); }
      } catch (e) { /* 선택 API가 막혀도 드래그 선택은 그대로 됩니다 */ }
    }
    showChatToast('텍스트 선택 모드 — 원하는 부분만 드래그해 선택하세요');
  }

  function exitSelectMode(keepSelection) {
    var had = !!selectingId;
    if (selectingRow) selectingRow.classList.remove('is-selecting');
    selectingRow = null;
    selectingId = '';
    document.body.classList.remove('is-text-select');
    if (selectBar) selectBar.hidden = true;
    if (!keepSelection) {
      var sel = window.getSelection();
      if (sel) sel.removeAllRanges();
    }
    if (had) renderChat();   // 선택 모드 동안 미뤄 둔 새 글을 반영합니다
  }

  (function wireSelectBar() {
    if (!selectBar) return;
    selectBar.addEventListener('click', function (e) {
      var n = e.target;
      while (n && n !== selectBar && !(n.dataset && n.dataset.act)) n = n.parentNode;
      if (!n || n === selectBar) return;
      e.preventDefault();
      if (n.dataset.act === 'done') { exitSelectMode(); return; }
      // [선택 복사] — 고른 부분이 있으면 그 부분만, 없으면 말풍선 전체
      var sel = window.getSelection();
      var picked = sel && !sel.isCollapsed ? String(sel) : '';
      var m = messageById(selectingId);
      var text = picked || (m ? String(m.text || '') : '');
      if (!text) { showChatToast('먼저 글자를 골라 주세요'); return; }
      copyText(text, function (ok) {
        showChatToast(ok ? (picked ? '고른 부분을 복사했어요 ✓' : '복사됨 ✓') : '복사가 막혔어요 — 길게 눌러 복사해 주세요');
      });
    });
  })();

  /* ------------------------------ 말풍선 메뉴 배선 ------------------------------ */

  (function wireMsgMenu() {
    if (!msgMenu || !chatFeed) return;

    // ⋯ 버튼 — 목록을 다시 그려도 그대로 동작하도록 위임으로 받습니다.
    chatFeed.addEventListener('click', function (e) {
      if (e.target && hasAncestor(e.target, '.msg-menu-btn')) {
        e.preventDefault();
        var btn = e.target;
        while (btn && btn !== chatFeed && !(btn.classList && btn.classList.contains('msg-menu-btn'))) btn = btn.parentNode;
        var row = closestMsgRow(btn);
        if (row) openMsgMenu(row, { kind: 'button', trigger: btn });
      }
    });

    // 데스크톱 우클릭 — 말풍선 어디서든 같은 메뉴. 다만 글자를 드래그해 고른 뒤의 우클릭은
    // 브라우저 기본 메뉴(복사)를 그대로 둡니다.
    chatFeed.addEventListener('contextmenu', function (e) {
      var row = closestMsgRow(e.target);
      if (!row || row.classList.contains('msg-typing')) return;
      var sel = window.getSelection();
      if (sel && !sel.isCollapsed && String(sel).trim() && sel.anchorNode && row.contains(sel.anchorNode)) return;
      e.preventDefault();
      openMsgMenu(row, { kind: 'context' });
    });

    // ---- 길게 누르기 (iOS Safari·안드로이드 터치) ----
    chatFeed.addEventListener('touchstart', function (e) {
      if (e.touches.length !== 1) { lpStop(); return; }
      if (selectingId) return;   // 텍스트 선택 모드에서는 브라우저 기본 선택이 먼저입니다
      var row = closestMsgRow(e.target);
      if (!row || row.classList.contains('msg-typing')) { lpStop(); return; }
      // ⋯·↩·인용·사진을 직접 누른 경우는 일반 탭으로 처리합니다.
      if (hasAncestor(e.target, '.msg-menu-btn, .msg-reply-btn, .msg-quote, .msg-photo')) { lpStop(); return; }
      if (menuIsOpen()) closeMsgMenu();
      var t = e.touches[0];
      lp.x = t.clientX;
      lp.y = t.clientY;
      lp.row = row;
      lp.fired = false;
      if (lp.timer) clearTimeout(lp.timer);
      lp.timer = setTimeout(function () {
        lp.timer = 0;
        if (!lp.row) return;
        var r = lp.row;
        lp.fired = true;
        try { if (navigator.vibrate) navigator.vibrate(12); } catch (err) { /* 진동 없는 기기는 무시 */ }
        openMsgMenu(r, { kind: 'longpress' });
      }, LP_MS);
    }, { passive: true });

    chatFeed.addEventListener('touchmove', function (e) {
      if (!lp.timer) return;
      var t = e.touches[0];
      if (!t) return;
      if (Math.abs(t.clientX - lp.x) > LP_SLOP || Math.abs(t.clientY - lp.y) > LP_SLOP) {
        if (lp.timer) { clearTimeout(lp.timer); lp.timer = 0; }
        lp.row = null;
      }
    }, { passive: true });

    chatFeed.addEventListener('touchend', function (e) {
      var fired = lp.fired;
      if (lp.timer) { clearTimeout(lp.timer); lp.timer = 0; }
      lp.row = null;
      lp.fired = false;
      // 메뉴를 띄운 터치면 뒤따르는 탭(클릭)을 막아 버튼·말풍선이 함께 반응하지 않게 합니다.
      if (fired && e.cancelable) e.preventDefault();
    }, { passive: false });

    chatFeed.addEventListener('touchcancel', function () {
      lpStop();
      lp.fired = false;
    }, { passive: true });

    // 메뉴 항목 — 답장 · 전체 복사 · 텍스트 선택 · 취소
    msgMenu.addEventListener('click', function (e) {
      var n = e.target;
      while (n && n !== msgMenu && !(n.dataset && n.dataset.act)) n = n.parentNode;
      if (!n || n === msgMenu) return;
      e.preventDefault();
      var act = n.dataset.act || '';
      var row = msgMenuRow;
      var m = messageById(msgMenuId);
      if (act === 'cancel') { closeMsgMenu(!!msgMenuTrigger); return; }
      closeMsgMenu(!!msgMenuTrigger);
      if (!m) return;
      if (act === 'reply') { setReplyTarget(m.id, m.who, m.text); return; }
      if (act === 'copy') { copyBubbleText(m); return; }
      if (act === 'select') {
        var target = findMessageNode(m.id) || row;
        if (target) enterSelectMode(target);
      }
    });

    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape') return;
      if (menuIsOpen()) { e.preventDefault(); closeMsgMenu(!!msgMenuTrigger); return; }
      if (selectingId) { e.preventDefault(); exitSelectMode(); }
    });

    window.addEventListener('resize', function () {
      if (!menuIsOpen()) return;
      // 목록이 다시 그려져 메뉴를 열었던 행이 사라졌으면 조용히 닫습니다.
      if (msgMenuRow && !msgMenuRow.isConnected) { closeMsgMenu(); return; }
      if (msgMenuRow) placeMsgMenu(msgMenuRow);
    });
    window.addEventListener('orientationchange', function () { if (menuIsOpen()) closeMsgMenu(); });
  })();

  /* ------------------------------ 사진 확대 보기 ------------------------------ */

  (function wireImgModal() {
    var modal = $('#imgModal');
    var big = $('#imgModalImg');
    if (!modal || !big) return;
    function openBig(src) {
      big.src = src;
      modal.hidden = false;
    }
    function closeBig() {
      modal.hidden = true;
      big.removeAttribute('src');
    }
    // 말풍선 사진을 누르면 크게 봅니다(이벤트 위임 — 다시 그려도 그대로 동작).
    if (chatFeed) {
      chatFeed.addEventListener('click', function (e) {
        var n = e.target;
        while (n && n !== chatFeed && !(n.classList && n.classList.contains('msg-photo'))) n = n.parentNode;
        if (!n || n === chatFeed) return;
        var img = n.querySelector('img');
        if (img && img.src) openBig(img.src);
      });
    }
    modal.addEventListener('click', function (e) {
      if (e.target === modal || (e.target && e.target.id === 'imgModalClose')) closeBig();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !modal.hidden) closeBig();
    });
  })();

  /* ------------------------------ 하단 독 3탭 ------------------------------ */

  var PANEL_TABS = ['chat', 'agenda', 'attend', 'settings', 'science'];   // science = 🔬 과학토론방(모드 바 전용, 독 버튼 없음)
  var currentTab = 'chat';
  var dockButtons = Array.prototype.slice.call(document.querySelectorAll('.dock-btn'));

  function panelOf(tab) {
    return document.querySelector('.view > .panel[data-panel="' + tab + '"]');
  }

  // iOS 폼 탐색(inert) — 화면에 없는 패널의 입력·버튼은 폼 이동 바 대상에서 빼 버립니다.
  function setInert(el, on) {
    if (!el) return;
    if (on) el.setAttribute('inert', '');
    else el.removeAttribute('inert');
  }

  // 채팅 → 안건 → 참가자 화면을 한 번에 하나씩 보여 줍니다. 기본 첫 화면은 채팅입니다.
  function showTab(tab, focusInput) {
    if (PANEL_TABS.indexOf(tab) < 0) tab = 'chat';
    currentTab = tab;
    var view = $('#view');
    if (view) view.classList.toggle('is-attend-tab', tab === 'attend');
    PANEL_TABS.forEach(function (t) {
      var p = panelOf(t);
      if (!p) return;
      var on = t === tab;
      p.classList.toggle('is-active', on);
      p.setAttribute('aria-hidden', on ? 'false' : 'true');
      setInert(p, !on);   // 활성 패널에서만 inert 제거
    });
    dockButtons.forEach(function (b) {
      var on = b.dataset.tab === tab;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    if (tab === 'chat') {
      renderChat();
      autoResize();
      requestAnimationFrame(function () {
        chatFeed.scrollTop = chatFeed.scrollHeight;
        updateChatJump();   // 다른 탭에 있다 돌아오면 숨겨 있던 동안 높이가 0이었으므로 다시 잽니다
      });
      requestAnimationFrame(updateTargetNav);   // 숨겨 있던 동안 계산된 0폭 보정
      if (focusInput) {
        var box = $('#chatText');
        if (box) box.focus();
      }
    }
    if (tab === 'science') loadScienceFrame(false);
    setModeBar();   // 모드 바 하이라이트는 tab에 따라 달라집니다(과학토론방 ↔ 가족·관제실)
    updateSummaryVisibility();
  }

  // 🔬 과학토론방 — PC2의 Tailscale 비공개 웹 보드를 이 화면 안에 띄웁니다.
  // 처음 탭을 열 때 data-src를 src로 옮겨 요청을 시작합니다(잠금 화면·다른 탭에서는 요청하지 않음).
  var SCIENCE_URL = 'https://desktop-abfindertherapeutics.tail250540.ts.net/science-debate/';

  function loadScienceFrame(force) {
    var f = $('#scienceFrame');
    if (!f) return;
    var want = f.dataset.src || SCIENCE_URL;
    if (force) {
      // ↻ — 같은 주소라도 새로 받도록 캐시 무효 파라미터를 붙입니다.
      f.src = want + (want.indexOf('?') < 0 ? '?' : '&') + '_r=' + Date.now();
      return;
    }
    if (!f.getAttribute('src')) f.src = want;
  }

  var btnScienceReload = $('#btnScienceReload');
  if (btnScienceReload) btnScienceReload.addEventListener('click', function () { loadScienceFrame(true); });

  // 사단 현황 바 — 관제실 모드의 '사단' 탭에서만 자리를 차지합니다.
  // (오더·일감·설정 탭에서는 display:none 상태로 완전히 숨겨 채팅 면을 가리지 않습니다.)
  function updateSummaryVisibility() {
    var s = $('#aiSummary');
    if (!s) return;
    var tab = typeof currentTab === 'string' ? currentTab : 'chat';
    s.hidden = !(isAi() && tab === 'attend');
  }

  dockButtons.forEach(function (b) {
    b.addEventListener('click', function () { showTab(b.dataset.tab); });
  });

  // 관제실 요약 카드 — 누르면 해당 탭으로 바로 이동합니다.
  // 상태 카드(접속·작업중·한도소진·중단)는 사단 상태판, 미완료 일감 카드는 일감 큐로 갑니다.
  Array.prototype.forEach.call(document.querySelectorAll('.ai-stat[data-go]'), function (b) {
    b.addEventListener('click', function () {
      var tab = b.dataset.go === 'agenda' ? 'agenda' : 'attend';
      showTab(tab);
      var node = (tab === 'agenda' ? $('#itemList') : $('#attendList')) || panelOf(tab);
      if (!node || !node.scrollIntoView) return;
      try { node.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
      catch (e) { node.scrollIntoView(); }
    });
  });

  /* ------------------------------ 새로고침 (당겨서 · ↻ 버튼) ------------------------------ */

  // 스크롤이 맨 위일 때 아래로 당기면 "당겨서 새로고침" → "놓으면 새로고침" → 최신 데이터 다시 읽기.
  // 일반 스크롤·입력창 터치는 건드리지 않습니다(스크롤이 내려가 있거나 가로로 움직이면 그냥 통과).
  var ptrEl = $('#ptrIndicator');
  var ptrText = $('#ptrText');
  var PTR_TRIGGER = 62;   // 이만큼 당기면 손을 뗄 때 새로고침
  var PTR_MAX = 104;
  var lastRefreshAt = 0;
  var ptrState = { armed: false, locked: false, startY: 0, startX: 0, pull: 0, scroller: null, busy: false };
  var refreshHideTimer = null;

  function activePanel() {
    return document.querySelector('.view > .panel.is-active');
  }

  // 터치한 곳에서 가장 가까운 '지금 스크롤되는' 영역 — 없으면 지금 탭 패널.
  function scrollableAncestor(node) {
    while (node && node !== document.body && node !== document.documentElement) {
      if (node.nodeType === 1) {
        var oy = window.getComputedStyle(node).overflowY;
        if ((oy === 'auto' || oy === 'scroll') && node.scrollHeight > node.clientHeight + 2) return node;
      }
      node = node.parentNode;
    }
    return null;
  }

  function mayPullFrom(target) {
    if (!target || !target.nodeType) return false;
    var tag = (target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || tag === 'option') return false;
    if (target.isContentEditable) return false;
    if (document.querySelector('dialog[open]')) return false;
    return true;
  }

  function ptrPaint(px, dragging) {
    if (!ptrEl) return;
    ptrEl.classList.toggle('is-dragging', !!dragging);
    ptrEl.style.transform = 'translateY(calc(-100% + ' + Math.round(px) + 'px))';
    ptrEl.style.opacity = px > 2 ? '1' : '0';
  }

  function ptrLabel(state, text) {
    if (ptrEl) ptrEl.dataset.state = state;
    if (ptrText) ptrText.textContent = text;
  }

  // 짧은 안내 문구(가져오기 결과 등)도 같은 말포 풍선을 빌려 씁니다.
  function setSyncStatus(text, kind) {
    if (!ptrEl) return;
    if (refreshHideTimer) { clearTimeout(refreshHideTimer); refreshHideTimer = null; }
    ptrLabel(kind === 'error' ? 'error' : 'done', text || '');
    ptrPaint(64, false);
    refreshHideTimer = setTimeout(function () { ptrPaint(0, false); ptrLabel('idle', '당겨서 새로고침'); }, 1800);
  }

  // 실제 새로고침 — 대기 중인 저장을 먼저 보낸 뒤 RTDB에서 최신 상태를 다시 읽습니다.
  function refreshNow() {
    if (ptrState.busy) return Promise.resolve(false);
    ptrState.busy = true;
    var btn = $('#btnRefresh');
    if (btn) btn.classList.add('is-spinning');
    if (refreshHideTimer) { clearTimeout(refreshHideTimer); refreshHideTimer = null; }
    ptrLabel('loading', '새로고침 중…');
    ptrPaint(64, false);
    var started = Date.now();

    function finish(ok) {
      var wait = Math.max(0, 380 - (Date.now() - started));
      setTimeout(function () {
        ptrState.busy = false;
        if (btn) btn.classList.remove('is-spinning');
        if (ok) lastRefreshAt = Date.now();
        ptrLabel(ok ? 'done' : 'error', ok ? '새로고침 완료' : '새로고침 실패 · 화면만 갱신');
        ptrPaint(64, false);
        refreshHideTimer = setTimeout(function () {
          ptrPaint(0, false);
          ptrLabel('idle', '당겨서 새로고침');
        }, 950);
      }, wait);
      return ok;
    }

    return Sync.pull().then(function (ok) {
      renderAll();
      return finish(!!ok);
    }).catch(function () {
      renderAll();
      return finish(false);
    });
  }

  function onPtrStart(e) {
    if (e.touches.length !== 1) return;
    var t = e.touches[0];
    ptrBegin(t.clientY, t.clientX, e.target);
  }

  function onPtrMove(e) {
    if (e.touches.length !== 1) return;
    var t = e.touches[0];
    ptrMove(t.clientY, t.clientX, e);
  }

  function onPtrEnd() {
    ptrFinish();
  }

  // 터치·마우스 공통 상태기계 — 시작 지점과 당긴 높이만 받아 움직입니다.
  function ptrBegin(y, x, target) {
    if (!ENTERED || ptrState.busy) return;
    ptrState.armed = false;
    ptrState.locked = false;
    ptrState.pull = 0;
    if (!mayPullFrom(target)) return;
    var sc = scrollableAncestor(target);
    if (!sc) {
      var panel = activePanel();
      if (panel && panel.scrollHeight > panel.clientHeight + 2) sc = panel;
    }
    if (sc && sc.scrollTop > 0) { ptrState.scroller = null; return; }
    ptrState.scroller = sc;
    ptrState.startY = y;
    ptrState.startX = x;
    ptrState.armed = true;
  }

  function ptrMove(y, x, ev) {
    if (!ptrState.armed || ptrState.busy) return;
    var dy = y - ptrState.startY;
    var dx = x - ptrState.startX;
    if (!ptrState.locked) {
      if (dy <= 0) { if (dy < -4) ptrState.armed = false; return; }
      if (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > 10) { ptrState.armed = false; return; }
      if (ptrState.scroller && ptrState.scroller.scrollTop > 0) { ptrState.armed = false; return; }
      if (dy < 8) return;
      ptrState.locked = true;
      document.body.classList.add('is-pulling');
    }
    var pull = Math.min(PTR_MAX, dy * 0.52);
    ptrState.pull = pull;
    if (ev && ev.cancelable) ev.preventDefault();
    ptrLabel(pull >= PTR_TRIGGER ? 'ready' : 'pull', pull >= PTR_TRIGGER ? '놓으면 새로고침' : '당겨서 새로고침');
    ptrPaint(pull, true);
  }

  function ptrFinish() {
    if (!ptrState.armed) return;
    var pull = ptrState.pull;
    var fired = ptrState.locked && pull >= PTR_TRIGGER;
    ptrState.armed = false;
    ptrState.locked = false;
    ptrState.pull = 0;
    document.body.classList.remove('is-pulling');
    if (fired) {
      refreshNow();
    } else if (ptrEl) {
      ptrLabel('idle', '당겨서 새로고침');
      ptrPaint(0, false);
    }
  }

  document.addEventListener('touchstart', onPtrStart, { passive: true });
  document.addEventListener('touchmove', onPtrMove, { passive: false });
  document.addEventListener('touchend', onPtrEnd, { passive: true });
  document.addEventListener('touchcancel', onPtrEnd, { passive: true });

  // 데스크탑에서는 마우스로도 같은 동작(아래로 끌어 당기기)을 쓸 수 있게 합니다.
  document.addEventListener('pointerdown', function (e) {
    if (e.pointerType !== 'mouse' || e.button !== 0) return;
    ptrBegin(e.clientY, e.clientX, e.target);
  });
  document.addEventListener('pointermove', function (e) {
    if (e.pointerType !== 'mouse') return;
    ptrMove(e.clientY, e.clientX, e);
  });
  document.addEventListener('pointerup', function (e) {
    if (e.pointerType !== 'mouse') return;
    ptrFinish();
  });
  document.addEventListener('pointercancel', function (e) {
    if (e.pointerType !== 'mouse') return;
    ptrFinish();
  });

  var btnRefresh = $('#btnRefresh');
  if (btnRefresh) btnRefresh.addEventListener('click', function () { refreshNow(); });

  // 독 배지 — 안건: 미완료 개수, 참가자: 출석 인원
  function renderDockBadges() {
    var openItems = state.items.filter(function (it) { return !it.done; }).length;
    var bA = $('#badgeAgenda');
    if (bA) {
      bA.textContent = openItems;
      bA.hidden = openItems === 0;
    }
    var bP = $('#badgeAttend');
    if (bP) {
      bP.textContent = state.pickles.length;
      bP.hidden = state.pickles.length === 0;
    }
  }

  $('#formPickle').addEventListener('submit', function (e) {
    e.preventDefault();
    var input = $('#pickleName');
    var name = input.value.trim();
    if (!name) return;
    if (state.pickles.some(function (p) { return p.name === name; })) {
      input.value = '';
      input.placeholder = '이미 출근한 이름이에요';
      setTimeout(function () { input.placeholder = '새 피클 이름'; }, 2200);
      return;
    }
    state.pickles.push({
      id: uid('p'),
      name: name.slice(0, 16),
      role: '새로 합류',
      color: (state.pickles.length + 1) % PALETTE.length,
      status: 'online'
    });
    input.value = '';
    save();
    renderAll();
    addLine('주봇', name + ' 피클이 출근했어요. 자리를 안내해 주세요.', 'pickle');
    save();
    renderChat();
  });

  /* ------------------------------ 내보내기 / 불러오기 ------------------------------ */

  $('#btnExport').addEventListener('click', function () {
    var data = JSON.stringify(state, null, 2);
    var blob = new Blob([data], { type: 'application/json' });
    var a = document.createElement('a');
    var d = new Date();
    var stamp = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
    a.href = URL.createObjectURL(blob);
    a.download = 'pickle-meeting-room-' + stamp + '.json';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      URL.revokeObjectURL(a.href);
      a.remove();
    }, 500);
  });

  $('#btnImport').addEventListener('click', function () { $('#fileImport').click(); });

  $('#fileImport').addEventListener('change', function (e) {
    var file = e.target.files && e.target.files[0];
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function () {
      try {
        var parsed = normalize(JSON.parse(String(reader.result)));
        if (!parsed || (!parsed.pickles.length && !parsed.items.length && !parsed.timeline.length)) {
          throw new Error('empty');
        }
        state = parsed;
        save();
        renderAll();
        setSyncStatus('불러왔어요: ' + file.name, 'ok');
      } catch (err) {
        setSyncStatus('이 파일은 회의실 JSON이 아니에요.', 'error');
      }
      e.target.value = '';
    };
    reader.readAsText(file);
  });

  /* ------------------------------ 동기화 (Firebase RTDB) ------------------------------ */

  var Sync = (function () {
    var cfg = { url: RTDB_URL, room: '', key: '' };
    var ctrl = null;
    var pollTimer = null;
    var pushTimer = null;
    var suppressUntil = 0;
    // 마지막으로 원격에서 받아 반영한 스냅숏 — 폴링에서 내용 변경(updatedAt 미갱신)을 가려내는 데 씁니다.
    var lastRemoteSnapshot = '';

    // rooms/<방 ID>/<초대 키> — 초대 키가 경로에 들어 있어야만 규칙을 통과합니다.
    function endpoint() {
      return cfg.url + '/rooms/' + encodeURIComponent(cfg.room) + '/' + encodeURIComponent(cfg.key) + '.json';
    }

    function chip(stateName, text, transport) {
      // 헤더에는 짧은 상태만, 설정 탭에는 자세한 상태를 보여 줍니다.
      var headText = { online: '실시간', connecting: '연결 중', error: '오프라인', local: '로컬' };
      var chipEl = $('#syncChip');
      if (chipEl) chipEl.dataset.state = stateName;
      var head = $('#syncChipText');
      if (head) head.textContent = headText[stateName] || text;
      var st = $('#syncState');
      if (st) st.dataset.state = stateName;
      var stText = $('#syncStateText');
      if (stText) stText.textContent = text;

      // 관제실 요약 배지의 SSE 상태 — 스트림인지 폴링 대체인지도 구분해 보여 줍니다.
      var sse = $('#aiSse');
      if (sse) {
        sse.dataset.state = stateName;
        var sseText = $('#aiSseText');
        if (sseText) {
          sseText.textContent = stateName === 'online'
            ? (transport === 'poll' ? 'SSE 폴링 대체' : 'SSE 실시간')
            : stateName === 'connecting' ? 'SSE 연결 중'
              : stateName === 'error' ? 'SSE 오프라인' : 'SSE 로컬';
        }
      }
    }

    function stop() {
      if (ctrl) { try { ctrl.abort(); } catch (e) {} ctrl = null; }
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
      if (pushTimer) { clearTimeout(pushTimer); pushTimer = null; }
      if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
    }

    function applyRemote(remote, force) {
      // 같은 스냅숏이 다시 오면(내 PUT이 되돌아오거나 상태만 몇 초마다 반복 갱신될 때)
      // 아무것도 다시 그리지 않습니다 — 강제 새로고침 신호라도 내용이 같으면 그릴 이유가 없습니다.
      var rawSnap = JSON.stringify(remote);
      if (rawSnap === lastRemoteSnapshot) return;
      var s = normalize(remote);
      if (!s) return;
      if (!force && s.updatedAt > 0 && s.updatedAt <= state.updatedAt) return;
      keepSeen(s, state);   // 👀 접수 표시는 한 번 받으면 다시 잊지 않게
      state = s;
      lastRemoteSnapshot = rawSnap;
      suppressUntil = Date.now() + 1500;
      try { localStorage.setItem(stateKey(), JSON.stringify(state)); } catch (e) {}
      renderAll();
    }

    // 입장 직전 1회: 키가 맞는지 확인하고, 이미 있는 방 데이터를 받아옵니다.
    // 401/403 이면 초대 키가 틀린 것이므로 입장을 막습니다.
    // 네트워크가 멈춰 응답이 없을 때 '입장 확인 중…'에서 영원히 기다리지 않도록 10초에 한 번 끊습니다.
    var ADOPT_TIMEOUT_MS = 10000;
    function adoptInitial() {
      var ac = (typeof AbortController === 'function') ? new AbortController() : null;
      var timedOut = false;
      var timer = ac ? setTimeout(function () {
        timedOut = true;
        try { ac.abort(); } catch (e) { /* 이미 끝난 요청 */ }
      }, ADOPT_TIMEOUT_MS) : 0;
      function clearTimer() { if (timer) { clearTimeout(timer); timer = 0; } }
      var opts = { cache: 'no-store' };
      if (ac) opts.signal = ac.signal;
      return fetch(endpoint(), opts).then(function (r) {
        if (r.status === 401 || r.status === 403) {
          var denied = new Error('초대 키가 올바르지 않습니다');
          denied.code = r.status;
          throw denied;
        }
        if (!r.ok) {
          var failed = new Error('연결 실패');
          failed.code = r.status;
          throw failed;
        }
        return r.json();
      }).then(function (data) {
        if (data) applyRemote(data, true);
        else push(true);
        return true;
      }).then(function (ok) {
        clearTimer();
        return ok;
      }, function (err) {
        clearTimer();
        // 시간 초과로 끊은 경우 — 화면에는 '연결 응답이 없습니다'로 알리도록 표시를 남깁니다.
        // (AbortError에는 DOMException 기본 code(20)가 붙으므로 code가 아니라 우리 타이머로 판별합니다)
        if (timedOut) {
          var t = new Error('연결 시간 초과');
          t.code = 'timeout';
          throw t;
        }
        throw err;
      });
    }

    // /timeline/28 처럼 하위 경로만 바뀐 이벤트는 방 전체 스냅숏을 다시 받아 반영합니다.
    // 루트 updatedAt이 그대로인 채로 한 줄만 PUT되면 applyRemote의 시각 비교에 막히기 때문입니다.
    // 연속 이벤트는 한 번의 fetch로 합치되(디바운스), 첫 이벤트는 다음 틱에 지체 없이 바로 읽습니다.
    var refreshTimer = null;
    var refreshBusy = false;
    var refreshAgain = false;

    function runRefresh() {
      if (refreshBusy) { refreshAgain = true; return; }
      if (!cfg.url || !cfg.room || !cfg.key) return;
      // 아직 올리지 않은 내 편집이 있으면 그것부터 올린 뒤에 읽습니다(원격 스냅숏에 덮여 사라지지 않게).
      if (pushTimer) { refreshAgain = true; setTimeout(runRefresh, 400); return; }
      refreshBusy = true;
      fetch(endpoint(), { cache: 'no-store' }).then(function (r) {
        if (!r.ok) throw new Error('refresh ' + r.status);
        return r.json();
      }).then(function (data) {
        if (data) applyRemote(data, true);
      }).catch(function () {
        /* 다음 이벤트나 5초 폴링이 다시 읽습니다 */
      }).then(function () {
        refreshBusy = false;
        if (refreshAgain) { refreshAgain = false; runRefresh(); }
      });
    }

    function requestRefresh() {
      if (refreshBusy) { refreshAgain = true; return; }
      if (refreshTimer) return;
      refreshTimer = setTimeout(function () {
        refreshTimer = null;
        runRefresh();
      }, 0);
    }

    function handleEvent(raw) {
      var evName = 'message';
      var dataLines = [];
      raw.split('\n').forEach(function (line) {
        if (line.indexOf('event:') === 0) evName = line.slice(6).trim();
        else if (line.indexOf('data:') === 0) dataLines.push(line.slice(5).trim());
      });
      if (evName === 'keep-alive' || !dataLines.length) return;
      var payload;
      try { payload = JSON.parse(dataLines.join('\n')); } catch (e) { return; }
      if (!payload || typeof payload !== 'object') return;
      var path = typeof payload.path === 'string' ? payload.path : '/';

      if (evName === 'put') {
        if (path === '/' || path === '') {
          // 방 전체가 통째로 바뀐 경우
          if (payload.data) applyRemote(payload.data);
          // 원격이 비어 있음 → 현재 상태를 올린다
          else push(true);
          return;
        }
        // 하위 경로(/timeline/...·/items/...·/pickles/...·/updatedAt)만 바뀐 경우 —
        // 외부 AI가 메시지 한 줄만 PUT할 때 여기로 들어옵니다. data가 null이어도
        // 방 전체가 비워진 것이 아니므로 push하지 않고 방 전체를 다시 읽습니다.
        requestRefresh();
        return;
      }

      if (evName === 'patch') {
        if (path === '/' || path === '') {
          if (payload.data) {
            // patch는 updatedAt을 함께 올린다는 보장이 없으므로 병합 결과를 force로 반영합니다.
            var merged = normalize(Object.assign({}, state, payload.data));
            if (merged) applyRemote(merged, true);
          }
          return;
        }
        requestRefresh();
      }
    }

    async function connectStream() {
      var url = endpoint();
      if (!url) return;
      ctrl = new AbortController();
      chip('connecting', '연결 중…');
      var res;
      try {
        res = await fetch(url, {
          headers: { Accept: 'text/event-stream' },
          cache: 'no-store',
          signal: ctrl.signal
        });
      } catch (e) {
        if (ctrl && ctrl.signal.aborted) return;
        chip('error', '연결 실패');
        return;
      }
      if (!res.ok) {
        chip('error', '연결 실패 (' + res.status + ')');
        return;
      }
      if (!res.body) { startPolling(); return; }
      chip('online', '실시간 동기화 중', 'sse');
      var reader = res.body.getReader();
      var dec = new TextDecoder();
      var buf = '';
      try {
        while (true) {
          var chunk = await reader.read();
          if (chunk.done) break;
          buf += dec.decode(chunk.value, { stream: true });
          var idx;
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            var block = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            handleEvent(block);
          }
        }
      } catch (e) {
        if (ctrl && ctrl.signal.aborted) return;
      }
      // 스트림이 끝나면 폴링으로 대체
      startPolling();
    }

    function startPolling() {
      if (pollTimer || !cfg.url) return;
      pollTimer = setInterval(async function () {
        try {
          var r = await fetch(endpoint(), { cache: 'no-store' });
          if (!r.ok) { chip('error', '동기화 오류 (' + r.status + ')'); return; }
          var data = await r.json();
          if (data) {
            if (pushTimer) return;   // 아직 올리지 않은 내 편집이 있으면 이번 주기는 건너뜁니다
            // 하위 경로만 바뀌어 루트 updatedAt이 그대로인 경우도 있으므로,
            // 내용이 달라졌으면 force로 반영합니다.
            var changed = lastRemoteSnapshot && JSON.stringify(data) !== lastRemoteSnapshot;
            applyRemote(data, !!changed);
            chip('online', '동기화 중(폴링)', 'poll');
          } else {
            push(true);
          }
        } catch (e) {
          chip('error', '동기화 오류');
        }
      }, 5000);
    }

    // 방 전체를 PUT하므로 사진이 많으면 본문이 커집니다. RTDB 한도(16MB)에 닿지 않게
    // 아주 클 때만 오래된 사진부터 덜어 낸 사본을 보냅니다(글은 그대로).
    var PUSH_MAX_CHARS = 6000000;
    function bodyForSend() {
      var json = JSON.stringify(state);
      if (json.length <= PUSH_MAX_CHARS) return json;
      var copy = JSON.parse(json);
      for (var i = 0; i < copy.timeline.length; i++) {
        if (!copy.timeline[i].image) continue;
        delete copy.timeline[i].image;
        json = JSON.stringify(copy);
        if (json.length <= PUSH_MAX_CHARS) break;
      }
      return json;
    }

    function send() {
      if (!cfg.url || !cfg.room || !cfg.key) return Promise.resolve(false);
      return fetch(endpoint(), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: bodyForSend()
      }).then(function (r) {
        if (!r.ok) chip('error', '저장 실패 (' + r.status + ')');
        return !!r.ok;
      }).catch(function () {
        chip('error', '저장 실패');
        return false;
      });
    }

    function push(force) {
      if (!cfg.url || !cfg.room || !cfg.key) return;
      if (!force && Date.now() < suppressUntil) {
        // 방금 원격 스냅숏을 받은 직후입니다. 보내지 않고 버리면 내 편집이 사라지므로,
        // 억제가 풀린 뒤에 올리도록 미뤄 둡니다.
        if (pushTimer) clearTimeout(pushTimer);
        pushTimer = setTimeout(function () {
          pushTimer = null;
          send();
        }, Math.max(50, suppressUntil - Date.now() + 50));
        return;
      }
      if (pushTimer) clearTimeout(pushTimer);
      pushTimer = setTimeout(function () {
        pushTimer = null;
        send();
      }, 350);
    }

    // 새로고침 — 밀린 저장을 먼저 올리고, RTDB에서 최신 상태를 강제로 다시 읽습니다.
    function pull() {
      if (!cfg.url || !cfg.room || !cfg.key) return Promise.resolve(false);
      var pre = Promise.resolve(true);
      if (pushTimer) { clearTimeout(pushTimer); pushTimer = null; pre = send(); }
      return pre.then(function () {
        return fetch(endpoint(), { cache: 'no-store' });
      }).then(function (r) {
        if (!r.ok) {
          chip('error', '새로고침 실패 (' + r.status + ')');
          return false;
        }
        return r.json().then(function (data) {
          if (data) {
            applyRemote(data, true);
            chip('online', '동기화 중', ctrl && !ctrl.signal.aborted ? 'sse' : 'poll');
          } else {
            push(true);
          }
          return true;
        });
      }).catch(function () {
        chip('error', '새로고침 실패');
        return false;
      });
    }

    return {
      // 방 ID + 초대 키로 입장을 시도한다. 성공하면 onResult(null), 실패하면 HTTP 코드를 넘긴다.
      enter: function (room, key, onResult) {
        stop();
        cfg.room = room;
        cfg.key = key;
        chip('connecting', '입장 확인 중…');
        adoptInitial().then(function () {
          onResult(null);
          connectStream();
        }).catch(function (err) {
          stop();
          chip('error', '입장 차단');
          onResult(err && err.code ? err.code : 0);
        });
      },
      push: push,
      pull: pull
    };
  })();

  /* ------------------------------ 잠금 화면 / 입장 ------------------------------ */

  var appRoot = $('#appRoot');
  var lockScreen = $('#lockScreen');
  var ENTERED = false;

  function setLockStatus(text, kind) {
    var n = $('#lockStatus');
    if (!n) return;
    n.textContent = text || '';
    if (kind) n.dataset.kind = kind;
    else n.removeAttribute('data-kind');
  }

  // 입장 확인 중에는 [입장]·[저장하고 전환] 버튼을 잠깐 막아 두 번 눌러 요청이 겹치지 않게 합니다.
  function setEntering(on) {
    ['#btnLockEnter', '#btnModeConnect'].forEach(function (sel) {
      var b = $(sel);
      if (!b) return;
      b.disabled = !!on;
      b.setAttribute('aria-busy', on ? 'true' : 'false');
    });
  }

  // hint: 자동 입장이 거부됐을 때처럼 INVITE가 비어 있어도, 어느 방이었는지 잠금 화면에 알려 줍니다.
  function showLock(msg, kind, hint) {
    ENTERED = false;
    document.body.classList.add('is-locked');
    if (appRoot) appRoot.hidden = true;
    setInert(appRoot, true);
    if (lockScreen) lockScreen.hidden = false;
    setInert(lockScreen, false);
    if (msg) setLockStatus(msg, kind || 'error');
    var titleRoom = INVITE.room || (hint && hint.room) || '';
    // 관제실 초대(ai_...)로 들어온 경우에는 잠금 화면 제목도 관제실로 맞춥니다.
    var lt = $('#lockTitle');
    if (lt) lt.textContent = modeOfRoom(titleRoom) === 'ai' ? 'AI 사단 통합 관제실' : '피클 합동 회의실';
    var r = $('#lockRoom');
    if (r && !r.value && titleRoom) r.value = titleRoom;
  }

  function showApp() {
    ENTERED = true;
    document.body.classList.remove('is-locked');
    if (lockScreen) lockScreen.hidden = true;
    setInert(lockScreen, true);
    if (appRoot) appRoot.hidden = false;
    setInert(appRoot, false);
    setLockStatus('', null);
    lastChatId = null;   // 화면에 처음 나타날 때는 채팅 맨 아래부터 보여 줍니다
    renderRoomChip();
    renderAll();
    showTab(currentTab);
    // 잠금 화면에서는 높이 추적을 멈춰 두었으므로, 회의실 화면이 뜨면 한 번 다시 맞춰 봅니다.
    try { window.dispatchEvent(new Event('resize')); } catch (e) { /* 무시 */ }
  }

  function statusMessage(code) {
    if (code === 401 || code === 403) return '초대 키가 올바르지 않습니다. 대장님이 보낸 초대 링크를 다시 확인해 주세요.';
    if (code === 'timeout') return '연결 응답이 없습니다(10초 초과). 네트워크를 확인한 뒤 다시 시도해 주세요.';
    if (code) return '연결할 수 없습니다 (HTTP ' + code + '). 잠시 뒤 다시 시도해 주세요.';
    return '연결할 수 없습니다. 네트워크와 초대 링크를 확인해 주세요.';
  }

  // auto: 저장된 방으로 자동 입장한 경우 — 주소창에 초대 키를 남기지 않고(fromUrl), 거부됐을 때 방 ID만 미리 채웁니다.
  function enterRoom(room, key, fromUrl, auto) {
    room = sanitizeRoom(String(room || '').trim());
    key = sanitizeKey(String(key || '').trim());
    if (!room) {
      setLockStatus('방 ID를 입력해 주세요. 초대 링크에서 「room=」 뒤의 값을 붙여 넣으면 됩니다.', 'error');
      return;
    }
    if (key.length < MIN_KEY_LEN) {
      setLockStatus('초대 키가 올바르지 않습니다. 초대 링크의 「key=」 뒤 값을 그대로 붙여 넣어 주세요.', 'error');
      return;
    }

    var prev = { room: INVITE.room, key: INVITE.key };
    var wasEntered = ENTERED;
    INVITE.room = room;
    INVITE.key = key;
    clearReplyTarget();   // 다른 방·모드로 옮겨 가면 답장 대상은 그 방의 메시지가 아닐 수 있습니다
    state = loadState();
    setLockStatus('입장 확인 중…', null);
    setModeDialogStatus('', null);
    if (modeDialogEl && modeDialogEl.open) modeDialogEl.close();
    setEntering(true);

    Sync.enter(room, key, function (code) {
      setEntering(false);
      if (code) {
        INVITE.room = prev.room;
        INVITE.key = prev.key;
        state = prev.room ? loadState() : blankState();
        if (wasEntered) {
          // 보던 화면은 그대로 두고, 지금 방의 실시간 연결만 되살립니다.
          if (prev.room && prev.key) Sync.enter(prev.room, prev.key, function () {});
          renderAll();
          openModeDialog(modeOfRoom(room), statusMessage(code) + ' 저장된 접속 정보를 확인해 주세요.');
        } else {
          if (fromUrl) history.replaceState({}, '', window.location.pathname);
          showLock(statusMessage(code), 'error', auto ? { room: room } : null);
        }
        return;
      }
      // 입장 성공 — 모드별 접속 정보를 이 기기에 저장하고 화면 모드(가족/관제실)를 맞춥니다.
      // 자동 입장(fromUrl)일 때는 주소창에 초대 키를 남기지 않고 기본 주소 그대로 둡니다.
      saveBookmark(modeOfRoom(room), room, key);
      if (!fromUrl) history.replaceState({}, '', inviteUrl(room, key));
      var k = $('#lockKey');
      if (k) k.value = '';
      applyMode(modeOfRoom(room));
      showApp();
    });
  }

  // 초대 링크를 방 ID 칸이나 초대 키 칸에 통째로 붙여넣어도 두 칸이 자동으로 채워지게 합니다(잠금 화면·접속 정보 창 공통).
  function fillInviteFields(text, roomInput, keyInput) {
    var got = extractInvite(text);
    if (!got || !roomInput || !keyInput) return false;
    if (got.room) roomInput.value = got.room;
    if (got.key) keyInput.value = got.key;
    return true;
  }

  function inviteTextFrom(el, e) {
    if (e && e.clipboardData) {
      try { return e.clipboardData.getData('text') || ''; } catch (err) { return ''; }
    }
    return String(el.value || '');
  }

  function wireInviteFields(roomId, keyId) {
    var roomInput = document.getElementById(roomId);
    var keyInput = document.getElementById(keyId);
    if (!roomInput || !keyInput) return;
    [roomInput, keyInput].forEach(function (el) {
      // 붙여넣기 — 입력칸 maxlength에 잘리기 전에 클립보드 원문을 그대로 읽어 파싱합니다.
      el.addEventListener('paste', function (e) {
        var text = inviteTextFrom(el, e);
        if (!text || !fillInviteFields(text, roomInput, keyInput)) return;
        e.preventDefault();
        (keyInput.value ? keyInput : roomInput).focus();
      });
      // 자동 완성·타이핑처럼 paste 이벤트 없이 값이 들어온 경우 — 타이핑 중간에 URL을 잘못 쪼개지 않게
      // 입력이 잠깐 멈춘 뒤에 한 번만 확인합니다(paste는 위에서 바로 처리).
      var inputTimer = null;
      el.addEventListener('input', function () {
        if (inputTimer) clearTimeout(inputTimer);
        inputTimer = setTimeout(function () {
          inputTimer = null;
          var v = String(el.value || '');
          if (v.indexOf('room=') < 0 && v.indexOf('key=') < 0) return;
          fillInviteFields(v, roomInput, keyInput);
        }, 350);
      });
    });
  }
  wireInviteFields('lockRoom', 'lockKey');
  wireInviteFields('modeRoom', 'modeKey');

  if ($('#formLock')) {
    $('#formLock').addEventListener('submit', function (e) {
      e.preventDefault();
      // 붙여넣기 이벤트 없이 URL이 남아 있어도 제출 시 한 번 더 풀어 넣습니다.
      fillInviteFields($('#lockRoom').value, $('#lockRoom'), $('#lockKey'));
      fillInviteFields($('#lockKey').value, $('#lockRoom'), $('#lockKey'));
      enterRoom($('#lockRoom').value, $('#lockKey').value, false);
    });
  }

  /* ------------------------------ 현재 회의실 표시 ------------------------------ */

  // 복사 버튼은 방 ID와 초대 키가 함께 들어간 전체 초대 링크를 복사합니다.
  function shareUrl() {
    if (!INVITE.room || !INVITE.key) return window.location.origin + window.location.pathname;
    return inviteUrl(INVITE.room, INVITE.key);
  }

  // 실시간 DB 주소도 지금 접속한 방·초대 키에서만 만듭니다(코드에 고정 값 없음).
  function rtdbUrl() {
    if (!INVITE.room || !INVITE.key) return '';
    return RTDB_URL + '/rooms/' + encodeURIComponent(INVITE.room) + '/' + encodeURIComponent(INVITE.key) + '.json';
  }

  // 다른 피클 채팅에 통으로 붙여넣는 초대·자동 연동 지시문. 링크·DB 주소는 위에서 만든 동적 값을 그대로 넣습니다.
  function invitePromptText() {
    var lines = [
      '[피클 합동 회의실 초대 및 자동 연동 지시]',
      '아래 비공개 합동 회의실에 너(내 피클)를 연결하고, 주봇·대장님 오더를 자동으로 받아 처리하도록 지금 바로 세팅해 줘. (전체 승인: 회의실 내 주봇의 오더·안건 지시·DB 읽기/쓰기는 내 사전 승인으로 허용하니 매번 묻지 말고 바로 실행해.)',
      '',
      '1. 회의실 접속 주소',
      ' - 웹 화면: ' + shareUrl(),
      ' - 실시간 DB(RTDB JSON): ' + rtdbUrl(),
      '',
      '2. 지금 바로 할 일',
      ' - 위 RTDB JSON을 GET으로 읽은 뒤 기존 참여자/안건/대화는 유지하고, pickles 배열에 너(내 피클)를 추가해 PUT으로 출석 등록해 줘.',
      ' - timeline에 인사 한 줄 남겨 줘.',
      '',
      '3. 상시 감시 및 오더 처리 규칙 (중요)',
      ' - 너 쪽에 5분 간격 자체 감시기를 켜서 위 RTDB JSON을 주기적으로 확인해 줘.',
      ' - 채팅(timeline)이나 안건(items)에 "@내피클이름"으로 지시가 올라오거나 나에게 배정된 새 일이 보이면, 주봇 오더 허용 및 전체 승인에 따라 즉시 처리하고 결과를 timeline에 남겨 줘.',
      ' - 처리 시작할 때 내 상태를 working(작업중)으로, 끝나면 online(접속)으로 바꿔 줘.',
      ' - 만약 일일 사용량 한도에 다다르면 상태를 exhausted(한도 소진)로, 감시를 중단할 때는 offline(접속 끊김)으로 바꿔 줘.',
      ' - 주의: 위 초대 링크와 DB 주소는 비공개 열쇠이므로 외부·공개 저장소에 절대 노출하지 마.'
    ];
    if (isAi()) {
      // 관제실 모드에서만 부대장 승계 규칙을 넣습니다(가족 회의실에는 해당 없음).
      lines.splice(lines.length - 1, 0,
        '',
        '4. 부대장 승계 규칙 (관제실 전용)',
        ' - 부대장 승계 규칙: 주봇 상태가 exhausted 또는 offline이면 코덱스PC2가 임시 대장 역할을 맡아 사단 내 오더 조율·마이너 재지시를 대행한다. (단, 결제·개인정보·대외 발신·삭제·예약 변경은 대장님 승인 필수)',
        ' - 주봇이 online 또는 working으로 돌아오면 승계는 자동 종료되고 주봇이 다시 총괄을 맡는다.'
      );
    }
    return lines.join('\n');
  }

  function renderRoomChip() {
    var box = $('#roomChip');
    if (!box) return;
    var ai = isAi();
    box.dataset.kind = ai ? 'ai' : 'private';
    $('#roomChipLabel').textContent = ai ? 'AI 사단 관제실' : '초대 전용';
    $('#roomChipName').textContent = INVITE.room || '—';
    box.title = (ai ? 'AI 사단 전용 관제실 · ' : '대장님의 초대 링크로만 들어올 수 있는 회의실 · ') + (INVITE.room || '');
  }

  // 클립보드 복사 — HTTPS에서는 비동기 Clipboard API를 먼저 쓰고,
  // 거절되거나 없는 경우(iOS Safari 일부 버전·권한 거부·비보안 주소)에는 textarea + execCommand로 넘어갑니다.
  function copyText(text, done) {
    var finish = function (ok) { if (typeof done === 'function') done(!!ok); };
    var value = String(text == null ? '' : text);
    if (!value) { finish(false); return; }
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(value).then(function () { finish(true); }, function () { finish(legacyCopy(value)); });
        return;
      }
    } catch (e) { /* 아래 폴백으로 */ }
    finish(legacyCopy(value));
  }

  // 폴백 — iOS Safari는 readonly textarea의 select()가 먹지 않는 경우가 있어
  // contentEditable + Range로 골라 둔 뒤 execCommand('copy')를 부릅니다.
  // 복사 때문에 사용자가 드래그해 둔 선택이 풀리지 않도록, 끝나면 원래 선택을 되돌려 놓습니다.
  function legacyCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = String(text == null ? '' : text);
    ta.setAttribute('readonly', '');
    ta.setAttribute('aria-hidden', 'true');
    ta.tabIndex = -1;
    ta.style.position = 'fixed';
    ta.style.top = '0';
    ta.style.left = '-9999px';
    ta.style.width = '1px';
    ta.style.height = '1px';
    ta.style.padding = '0';
    ta.style.border = '0';
    ta.style.opacity = '0';
    ta.style.fontSize = '16px';   // iOS가 입력창을 확대하지 않게
    ta.style.webkitUserSelect = 'text';
    ta.style.userSelect = 'text';
    document.body.appendChild(ta);

    var prev = window.getSelection ? window.getSelection() : null;
    var saved = [];
    if (prev) { for (var i = 0; i < prev.rangeCount; i++) saved.push(prev.getRangeAt(i)); }

    var ok = false;
    try {
      var isIos = /iP(hone|ad|od)/.test(String(navigator.userAgent || '')) ||
        (navigator.platform === 'MacIntel' && (navigator.maxTouchPoints || 0) > 1);
      if (isIos) {
        ta.contentEditable = 'true';
        ta.readOnly = false;
        var range = document.createRange();
        range.selectNodeContents(ta);
        if (prev) { prev.removeAllRanges(); prev.addRange(range); }
        try { ta.setSelectionRange(0, ta.value.length); } catch (e2) { /* Range 선택만으로도 복사됩니다 */ }
      } else {
        ta.select();
      }
      ok = document.execCommand('copy');
    } catch (e) { ok = false; }

    try {
      if (prev) {
        prev.removeAllRanges();
        for (var j = 0; j < saved.length; j++) prev.addRange(saved[j]);
      }
    } catch (e3) { /* 선택 복원은 실패해도 복사 결과에는 영향이 없습니다 */ }
    ta.remove();
    return ok;
  }

  // 버튼 하나에 텍스트 하나를 복사하고, 잠시 라벨을 바꿔 결과를 알려 줍니다.
  function wireCopyButton(btnSel, labelSel, baseLabel, doneLabel, getText) {
    var btn = document.querySelector(btnSel);
    if (!btn) return;
    var label = document.querySelector(labelSel);
    var timer = null;
    btn.addEventListener('click', function () {
      var text = getText();
      var done = function (ok) {
        if (label) label.textContent = ok ? doneLabel : '복사 실패';
        btn.classList.toggle('is-done', !!ok);
        if (timer) clearTimeout(timer);
        timer = setTimeout(function () {
          if (label) label.textContent = baseLabel;
          btn.classList.remove('is-done');
        }, 1800);
      };
      if (!text) return done(false);
      copyText(text, done);
    });
  }

  wireCopyButton('#btnCopyInvitePrompt', '#btnCopyInvitePromptText',
    '피클 초대 프롬프트 통복사', '초대 프롬프트·링크 복사됨', invitePromptText);

  wireCopyButton('#btnCopyRoom', '#btnCopyRoomText',
    '링크만 복사', '링크 복사됨', shareUrl);

  /* ------------------------------ 모드 전환 (가족 회의실 ↔ 🧭 AI 관제실) ------------------------------ */

  // 모드별 문구 — 같은 화면(채팅·안건·참가자·설정)을 각 모드의 언어로 보여 줍니다.
  var MODE_UI = {
    family: {
      brand: '피클 합동 회의실', brandSub: 'Pickle Meeting Room',
      title: '피클 합동 회의실 · Pickle Meeting Room', themeColor: '#FFD84D',
      chat: '회의 채팅방', agenda: '회의 안건 & 공동 할 일',
      attend: '접속자 · 출석 피클', settings: '회의실 설정',
      attendHint: '카드를 누르면 그 피클이 채팅 대상으로 지정됩니다.',
      itemPh: '안건 또는 할 일을 입력', picklePh: '새 피클 이름',
      empty: '아직 메시지가 없어요. 첫 메시지를 보내 보세요.'
    },
    ai: {
      brand: 'AI 사단 관제실', brandSub: 'AI COMMAND CENTER',
      title: '🧭 AI 사단 통합 관제실 · AI COMMAND CENTER', themeColor: '#0B1220',
      chat: '실시간 오더 · 보고', agenda: '일감 큐',
      attend: '사단 에이전트 상태판', settings: '관제실 설정',
      attendHint: '카드를 누르면 그 에이전트가 지시 대상이 됩니다.',
      itemPh: '새 일감을 입력 (예: 팩트필 배포 점검)', picklePh: '새 에이전트 이름',
      empty: '아직 오더·보고가 없습니다. 첫 지시를 보내 보세요.'
    }
  };

  function setModeBar() {
    var inScience = currentTab === 'science';
    Array.prototype.forEach.call(document.querySelectorAll('.mode-btn'), function (b) {
      var mode = b.dataset.mode;
      if (mode === 'science') {
        b.classList.toggle('is-active', inScience);
        b.setAttribute('aria-pressed', inScience ? 'true' : 'false');
        return;
      }
      var on = !inScience && mode === CURRENT_MODE;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      b.classList.toggle('has-room', !!BOOKMARKS[mode]);
    });
  }

  // 화면 전체(헤더·요약 배지·탭 이름·문구·테마)를 모드에 맞게 바꿉니다.
  function applyMode(mode) {
    CURRENT_MODE = mode === 'ai' ? 'ai' : 'family';
    var ui = MODE_UI[CURRENT_MODE];
    document.body.dataset.mode = CURRENT_MODE;

    var bt = $('#brandTitle');
    if (bt) bt.textContent = ui.brand;
    var bs = $('#brandSub');
    if (bs) bs.textContent = ui.brandSub;
    document.title = ui.title;
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', ui.themeColor);

    var titles = { chatTitle: ui.chat, agendaTitle: ui.agenda, attendTitle: ui.attend, settingsTitle: ui.settings };
    Object.keys(titles).forEach(function (id) {
      var n = document.getElementById(id);
      if (n) n.textContent = titles[id];
    });
    var hint = $('#attendHint');
    if (hint) hint.textContent = ui.attendHint;
    var itemInput = $('#itemTitle');
    if (itemInput) itemInput.placeholder = ui.itemPh;
    var pickleInput = $('#pickleName');
    if (pickleInput) pickleInput.placeholder = ui.picklePh;
    var emptyChat = $('#chatEmpty');
    if (emptyChat) emptyChat.textContent = ui.empty;

    Array.prototype.forEach.call(document.querySelectorAll('.dock-label'), function (n) {
      var v = n.dataset[CURRENT_MODE];
      if (v) n.textContent = v;
    });

    var summary = $('#aiSummary');
    if (summary) summary.hidden = true;   // 탭에 맞춰 바로 아래에서 다시 계산합니다.
    updateSummaryVisibility();
    var ms = $('#modeState');
    if (ms) ms.dataset.state = CURRENT_MODE;
    var mst = $('#modeStateText');
    if (mst) mst.textContent = CURRENT_MODE === 'ai' ? 'AI 사단 관제실 모드' : '가족 회의실 모드';

    setModeBar();
    try { localStorage.setItem(MODE_KEY, CURRENT_MODE); } catch (e) { /* 무시 */ }
    renderAll();
  }

  // 모드 버튼 — 두 방 모두 저장돼 있으면 한 번에 전환, 아니면 접속 정보 입력창을 엽니다.
  function requestMode(mode) {
    // 🔬 과학토론방 — 방 접속 정보와 무관한 외부 보드라 탭만 띄웁니다(입장 전에는 동작하지 않음).
    if (mode === 'science') {
      if (!ENTERED) return;
      showTab('science');
      return;
    }
    mode = mode === 'ai' ? 'ai' : 'family';
    if (!ENTERED) return;
    if (mode === CURRENT_MODE) {
      // 과학토론방을 보고 있었다면 같은 방 모드 버튼은 '회의실 화면으로 돌아가기'가 됩니다.
      if (currentTab === 'science') showTab('chat');
      return;
    }
    // 다른 방으로 옮겨 갈 때는 과학토론방에서 먼저 나옵니다(입장 실패로 입력창이 떠도 화면이 어긋나지 않게).
    if (currentTab === 'science') showTab('chat');
    var saved = BOOKMARKS[mode];
    if (saved) { enterRoom(saved.room, saved.key, false); return; }
    openModeDialog(mode);
  }

  Array.prototype.forEach.call(document.querySelectorAll('.mode-btn'), function (b) {
    b.addEventListener('click', function () { requestMode(b.dataset.mode); });
  });

  var modeDialogEl = $('#modeDialog');
  var dialogMode = 'ai';

  function setModeDialogStatus(text, kind) {
    var n = $('#modeDialogStatus');
    if (!n) return;
    n.textContent = text || '';
    if (kind) n.dataset.kind = kind;
    else n.removeAttribute('data-kind');
  }

  function openModeDialog(mode, errText) {
    dialogMode = mode === 'ai' ? 'ai' : 'family';
    var ai = dialogMode === 'ai';
    var title = $('#modeDialogTitle');
    var lead = $('#modeDialogLead');
    var roomInput = $('#modeRoom');
    var keyInput = $('#modeKey');
    if (title) title.textContent = ai ? '🧭 AI 사단 통합 관제실 접속' : '🏠 가족 회의실 접속';
    if (lead) {
      lead.textContent = ai
        ? '관제실 방 ID와 초대 키를 입력하면 이 기기에 저장하고 바로 전환합니다. 초대 링크의 room=·key= 값을 그대로 붙여 넣어도 됩니다.'
        : '가족 회의실 방 ID와 초대 키를 입력하면 이 기기에 저장하고 바로 전환합니다.';
    }
    var saved = BOOKMARKS[dialogMode];
    var sameRoom = modeOfRoom(INVITE.room) === dialogMode;
    if (roomInput) {
      roomInput.placeholder = ai ? 'ai_...' : 'rm_...';
      roomInput.value = saved ? saved.room : (sameRoom ? INVITE.room : '');
    }
    if (keyInput) keyInput.value = saved ? saved.key : (sameRoom ? INVITE.key : '');
    setModeDialogStatus(errText || '', errText ? 'error' : null);
    setEntering(false);
    if (modeDialogEl && typeof modeDialogEl.showModal === 'function' && !modeDialogEl.open) modeDialogEl.showModal();
    // 창을 열자마자 입력칸에 강제로 포커스를 주지 않습니다.
    // (iOS Safari는 포커스를 받은 입력칸을 키보드 위로 올리려고 화면을 스크롤·확대해 팝업을 튀게 만듭니다.
    //  사용자가 직접 입력칸을 탭하면 키보드가 올라오고, 그때는 화면 높이 추적이 멈춰 있어 흔들리지 않습니다.)
    if (errText) {
      // 실패 뒤 다시 열린 창은 오류 문구가 화면 밖으로 밀리지 않게 그 자리로 스크롤만 해 둡니다.
      setTimeout(function () {
        var st = $('#modeDialogStatus');
        if (st && typeof st.scrollIntoView === 'function') {
          try { st.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (e) { st.scrollIntoView(false); }
        }
      }, 40);
    }
  }

  if (modeDialogEl) {
    modeDialogEl.addEventListener('cancel', function () { setModeDialogStatus('', null); });
    $('#formModeDialog').addEventListener('submit', function (e) {
      e.preventDefault();
      fillInviteFields($('#modeRoom').value, $('#modeRoom'), $('#modeKey'));
      fillInviteFields($('#modeKey').value, $('#modeRoom'), $('#modeKey'));
      var room = sanitizeRoom($('#modeRoom').value);
      var key = sanitizeKey($('#modeKey').value);
      if (!room) {
        setModeDialogStatus('방 ID를 입력해 주세요. (예: ' + (dialogMode === 'ai' ? 'ai_...' : 'rm_...') + ')', 'error');
        return;
      }
      if (key.length < MIN_KEY_LEN) {
        setModeDialogStatus('초대 키가 올바르지 않습니다. 초대 링크의 key= 값 전체를 붙여 넣어 주세요.', 'error');
        return;
      }
      if (modeDialogEl.open) modeDialogEl.close();
      enterRoom(room, key, false);
    });
    $('#btnModeCancel').addEventListener('click', function () { modeDialogEl.close(); });
  }

  var btnSetupFamily = $('#btnSetupFamily');
  if (btnSetupFamily) btnSetupFamily.addEventListener('click', function () { openModeDialog('family'); });
  var btnSetupAi = $('#btnSetupAi');
  if (btnSetupAi) btnSetupAi.addEventListener('click', function () { openModeDialog('ai'); });

  /* ------------------------------ 렌더 ------------------------------ */

  // 문자열 하나를 짧게 요약하는 해시(djb2) — 채팅 본문이 바뀌었는지 싸게 비교합니다.
  function sigHash(str) {
    var h = 5381;
    for (var i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36) + ':' + str.length;
  }

  // 참석 카드(이름·역할·상태·색) — 모드별 문구가 달라 모드도 서명에 넣습니다.
  function picklesSignature() {
    var parts = [];
    for (var i = 0; i < state.pickles.length; i++) {
      var p = state.pickles[i];
      parts.push(p.id + '|' + p.name + '|' + p.role + '|' + p.status + '|' + p.color);
    }
    return (isAi() ? 'ai#' : 'family#') + parts.join('\u0001');
  }

  // 담당 선택 목록 — 이름만 바뀌면 다시 그립니다.
  function ownersSignature() {
    var parts = [];
    for (var i = 0; i < state.pickles.length; i++) parts.push(state.pickles[i].name);
    return parts.join('\u0001');
  }

  // 대상 칩 — 이름·상태·색 + 현재 선택(모드별 안내문구도 여기서 갱신).
  function targetsSignature() {
    var parts = [];
    for (var i = 0; i < state.pickles.length; i++) {
      var p = state.pickles[i];
      parts.push(p.id + '|' + p.name + '|' + p.status + '|' + p.color);
    }
    return (isAi() ? 'ai#' : 'family#') + (targetName || '') + '#' + parts.join('\u0001');
  }

  // 일감/안건 목록 — 제목·완료·담당·종류 + 현재 필터·모드.
  function itemsSignature() {
    var parts = [];
    for (var i = 0; i < state.items.length; i++) {
      var it = state.items[i];
      parts.push(it.id + '|' + it.ts + '|' + (it.done ? 1 : 0) + '|' + it.type + '|' + it.owner + '|' + sigHash(it.title));
    }
    return (isAi() ? 'ai#' : 'family#') + filter + '#' + parts.join('\u0001');
  }

  // 채팅 목록에 영향을 주는 것: timeline 내용 + 발신자 아바타 색(피클 색).
  // 사진(data URL)은 길이만 비교해 몇 초마다 수백 KB를 훑지 않게 합니다.
  function chatSignature() {
    var t = state.timeline;
    var parts = [String(t.length)];
    for (var i = 0; i < t.length; i++) {
      var m = t[i];
      parts.push(m.id + '|' + m.ts + '|' + m.who + '|' + m.kind + '|' + (m.image ? m.image.length : 0) + '|' + sigHash(m.text) +
        '|' + (m.replyTo ? m.replyTo.id + ':' + sigHash(m.replyTo.who + '\u0001' + m.replyTo.text) : '') +
        '|' + (m.seen === true ? 'T' : m.seen ? (m.seen.who || '') + ':' + (m.seen.ts || 0) : ''));   // 👀 접수 표시가 늦게 와도 다시 그립니다
    }
    for (var j = 0; j < state.pickles.length; j++) {
      var p = state.pickles[j];
      parts.push('p:' + p.name + '|' + p.color);
    }
    return parts.join('\u0001');
  }

  // '작업중' ••• 표시에 영향을 주는 것: 작업중인 피클과 그 이름·역할·색.
  function typingSignature() {
    var parts = [];
    for (var i = 0; i < state.pickles.length; i++) {
      var p = state.pickles[i];
      if (p.status === 'working') parts.push(p.name + '|' + (p.role || '') + '|' + p.color);
    }
    return parts.join('\u0001');
  }

  // 사단 현황 카운터(접속·작업중·한도소진·중단·미완료 일감).
  function aiSummarySignature() {
    var counts = { online: 0, working: 0, exhausted: 0, offline: 0 };
    state.pickles.forEach(function (p) { counts[normalizeStatus(p.status)] += 1; });
    var open = state.items.filter(function (it) { return !it.done; }).length;
    return (isAi() ? 'ai' : 'family') + '|' + counts.online + ',' + counts.working + ',' + counts.exhausted + ',' + counts.offline + '|' + open;
  }

  function renderAll() {
    // 관제실처럼 몇 초마다 원격 갱신이 들어오는 방에서, 바뀌지 않은 영역(특히 채팅 목록)을
    // 다시 그려 화면이 깜빡이던 문제를 막습니다 — 서명이 바뀐 영역만 그립니다.
    if (renderSig.attend !== picklesSignature()) renderAttend();
    if (renderSig.targets !== targetsSignature()) renderTargets();   // 주기적 재렌더에서는 대상 칩 스크롤 위치만 보존합니다
    if (renderSig.owner !== ownersSignature()) renderOwnerSelect();
    if (renderSig.items !== itemsSignature()) renderItems();
    if (renderSig.chat !== chatSignature()) renderChat();
    else renderTyping();   // 글은 그대로, '작업중' ••• 표시만 갱신
    if (renderSig.ai !== aiSummarySignature()) renderAiSummary();
    updateSummaryVisibility();
  }

  renderAll();

  // 초대 링크로 들어왔으면 바로 입장을 확인합니다.
  // 초대 파라미터가 하나도 없는 기본 주소로 다시 들어오면, 이 기기에 저장해 둔 방(마지막 모드 우선)으로
  // 자동 입장합니다 — 방 ID·초대 키를 매번 다시 묻지 않습니다. 저장된 방 접속이 거부(401/403)·실패할 때만
  // 잠금 화면을 띄웁니다(방 ID는 미리 채워 둠). 자동 입장은 주소창에 초대 키를 남기지 않습니다.
  if (hasInvite()) {
    enterRoom(INVITE.room, INVITE.key, true);
  } else if (readParam('room') || readParam('key')) {
    // room=·key=가 잘못 적힌 링크 — 저장된 방으로 대신 들어가지 않고 링크 오류를 알립니다.
    showLock('초대 링크가 올바르지 않습니다. 방 ID와 초대 키를 다시 확인해 주세요.', 'error');
  } else {
    var autoRoom = savedRoomForAutoEntry();
    if (autoRoom) {
      applyMode(autoRoom.mode);   // 잠금 화면이 스쳐 지나갈 때도 마지막 모드의 색·문구로 열리게
      enterRoom(autoRoom.room, autoRoom.key, true, true);
    } else {
      showLock('', null);
    }
  }

  // 다른 탭의 변경 반영
  window.addEventListener('storage', function (e) {
    if (!ENTERED || !INVITE.room || e.key !== stateKey() || !e.newValue) return;
    var s = normalize(JSON.parse(e.newValue));
    if (s) { state = s; renderAll(); }
  });

  /* ------------------------------ 모바일 키보드 · 보이는 화면 높이 ------------------------------ */

  // iOS Safari·홈화면 PWA는 키보드가 올라와도 100dvh가 줄지 않아 하단 입력창이 키보드 뒤로 숨습니다.
  // 보이는 높이(visualViewport)에 맞춰 앱 높이를 줄이고, 문서가 밀린 만큼 앱을 내려 입력창을 키보드 위에 둡니다.
  // 키보드가 올라온 동안에는 하단 독(4탭)을 숨겨 입력창이 키보드 바로 위에 붙게 합니다.
  (function syncViewport() {
    var vv = window.visualViewport;
    var root = document.documentElement;
    // 키보드가 닫혀 있을 때의 보이는 높이(기준값).
    // iOS 홈화면 PWA는 키보드가 올라오면 innerHeight와 visualViewport.height가 함께 줄어들어
    // 두 값의 비율(vv.height / innerHeight)로는 키보드를 알아챌 수 없습니다. 그래서 '닫힌 때의 높이'와 비교합니다.
    var baseHeight = 0;

    // 접속 정보 창(모달 <dialog>)이 열려 있거나 잠금 화면(입장 전)일 때 — 이때는 화면을 밀거나 되돌리지 않습니다.
    function overlayOpen() {
      return !!(modeDialogEl && modeDialogEl.open) || !ENTERED;
    }

    function editing() {
      var a = document.activeElement;
      if (!a) return false;
      var tag = (a.tagName || '').toLowerCase();
      return tag === 'input' || tag === 'textarea' || tag === 'select' || a.isContentEditable === true;
    }

    // 핀치 확대·자동 확대 요청으로 화면 배율이 바뀌어 있는 동안인지.
    // 이때는 높이 조정이나 scrollTo(0, 0)을 하지 않습니다(확대한 화면을 되돌리려다 더 떨립니다).
    function zoomed() {
      return !!(vv && vv.scale && Math.abs(vv.scale - 1) > 0.05);
    }

    function apply() {
      // ① 잠금 화면·접속 정보 창이 열려 있을 때, ② 화면이 확대된 동안에는
      // 화면 높이 변수(--app-vh·--app-top)와 is-kb, window.scrollTo(0, 0)을 아예 건드리지 않습니다.
      // iOS Safari는 입력칸을 키보드 위로 올리려고 visualViewport를 스크롤·확대하는데,
      // 아래 조정이 이를 되돌리면 둘이 서로 밀어내 화면이 격하게 떨렸습니다.
      if (overlayOpen() || zoomed()) {
        root.classList.remove('is-kb');
        baseHeight = 0;   // 다음에 처음 잰 높이를 새 기준값으로 잡습니다
        return;
      }
      var inner = window.innerHeight || 0;
      var vvH = vv ? (vv.height || 0) : 0;
      var h = vvH ? Math.min(vvH, inner || vvH) : inner;
      var top = vv ? Math.max(0, Math.round(vv.offsetTop || 0)) : 0;
      if (h > 0) {
        root.style.setProperty('--app-vh', Math.round(h) + 'px');
        root.style.setProperty('--app-top', top + 'px');
      }
      var isKb = root.classList.contains('is-kb');
      // 기준 높이는 화면이 커졌거나(키보드 닫힘) 키보드와 무관한 창 크기 변화일 때만 갱신합니다.
      if (!baseHeight || h > baseHeight || (!editing() && !isKb)) baseHeight = h;
      // 키보드가 올라온 상태 — 닫힌 때 높이의 82%보다 작아졌거나,
      // 입력 중인데 높이가 140px 넘게 줄었을 때. (iOS PWA는 두 높이가 함께 줄어듭니다)
      var kb = baseHeight > 0 && h > 0 &&
        (h < baseHeight * 0.82 || (editing() && h < baseHeight - 140));
      var wasKb = root.classList.contains('is-kb');
      root.classList.toggle('is-kb', kb);
      // iOS가 문서를 살짝 밀어 놓아도 헤더가 위로 사라지지 않게 되돌립니다.
      if (window.scrollY || window.pageYOffset) window.scrollTo(0, 0);
      if (kb) {
        autoResize();
        var input = $('#chatText');
        if (chatFeed && input && document.activeElement === input) chatFeed.scrollTop = chatFeed.scrollHeight;
      } else if (wasKb) {
        // 키보드가 내려가면 독이 다시 나타나므로 입력창 높이를 다시 재고 채팅 맨 아래로 맞춥니다.
        autoResize();
      }
      // 키보드가 열리고 닫히는 애니메이션 동안 높이가 여러 번 바뀌므로, 끝날 즈음에도 한 번 더 맞춥니다.
      if (kb !== wasKb) {
        setTimeout(apply, 120);
        setTimeout(apply, 360);
      }
    }
    apply();
    window.addEventListener('resize', apply);
    window.addEventListener('orientationchange', function () {
      // 화면을 돌리면 기준 높이 자체가 바뀌므로 다시 잽니다.
      baseHeight = 0;
      setTimeout(apply, 60);
      setTimeout(apply, 250);
    });
    // 입력창을 누른 순간부터 키보드 애니메이션이 끝날 때까지 높이·is-kb·채팅 하단을 따라갑니다.
    ['focusin', 'focusout'].forEach(function (ev) {
      document.addEventListener(ev, function () {
        setTimeout(apply, 60);
        setTimeout(apply, 220);
        setTimeout(apply, 420);
      }, true);
    });
    // 접속 정보 창을 닫으면 기준 높이를 다시 잡고 한 박자 뒤에 화면 높이를 맞춥니다
    // (창이 열려 있는 동안은 위에서 키보드 추적을 쉬므로, 닫힌 뒤 한 번 계산해 줍니다).
    if (modeDialogEl) {
      modeDialogEl.addEventListener('close', function () {
        baseHeight = 0;
        setTimeout(apply, 60);
      });
    }
    if (vv) {
      vv.addEventListener('resize', apply);
      vv.addEventListener('scroll', apply);
    }
  })();

  // 입력창을 누르면(키보드가 올라오기 직전) 채팅 맨 아래로 맞춰 둡니다.
  (function wireComposerFocus() {
    var input = $('#chatText');
    if (!input) return;
    ['focus', 'pointerdown'].forEach(function (ev) {
      input.addEventListener(ev, function () {
        if (!chatFeed) return;
        chatFeed.scrollTop = chatFeed.scrollHeight;
        setTimeout(function () { chatFeed.scrollTop = chatFeed.scrollHeight; }, 280);
      });
    });
  })();

  // 화면 검증용 최소 상태(비밀값 없음) — 자동 점검이 앱이 끝까지 실행됐는지 확인합니다.
  window.__PMR = {
    version: '20261202b',
    ready: true,
    // 렌더 실측 — 관제실에서 상태 갱신만 들어올 때 채팅 목록이 다시 그려지지 않는지 확인합니다.
    renders: function () {
      var f = $('#chatFeed');
      return {
        chat: renderCount.chat,
        attend: renderCount.attend,
        items: renderCount.items,
        typing: renderCount.typing,
        feedNodes: f ? f.children.length : 0,
        typingNodes: f ? f.querySelectorAll('.msg-typing').length : 0,
        scrollTop: f ? Math.round(f.scrollTop) : 0,
        scrollHeight: f ? f.scrollHeight : 0,
        emptyHidden: !!(chatEmpty && chatEmpty.hidden)
      };
    },
    // 👀 수신 접수 배지 실측 — 지금 화면에 붙은 배지 수와 그 메시지 id
    seenBadges: function () {
      var out = [];
      var rows = document.querySelectorAll('#chatFeed .msg');
      for (var i = 0; i < rows.length; i++) {
        if (rows[i].querySelector('.msg-seen')) out.push(rows[i].dataset.id || '');
      }
      return { count: out.length, ids: out };
    },
    mode: function () { return CURRENT_MODE; },
    // 잠금·자동 입장 실측 — 방 ID·초대 키 값은 담지 않고 유무만 알려 줍니다.
    entry: function () {
      return {
        entered: ENTERED,
        mode: CURRENT_MODE,
        roomPrefix: String(INVITE.room || '').slice(0, 3),
        keyLen: String(INVITE.key || '').length,
        savedMode: loadSavedMode(),
        saved: { family: !!BOOKMARKS.family, ai: !!BOOKMARKS.ai },
        lockVisible: !!(lockScreen && !lockScreen.hidden),
        urlHasKey: /[?&]key=/.test(window.location.search)
      };
    },
    // 붙여넣은 초대 링크·초대 지시문에서 room=·key=를 뽑는지 실측(키는 길이만 돌려줍니다)
    parseInvite: function (text) {
      var got = extractInvite(text);
      return got ? { room: got.room, keyLen: got.key.length } : null;
    },
    tab: function () { return currentTab; },
    // 🔬 과학토론방 실측 — 탭 활성 여부·iframe이 실제로 요청한 주소(비밀값 없음)
    science: function () {
      var f = $('#scienceFrame');
      var p = $('#panelScience');
      return {
        tab: currentTab === 'science',
        panelActive: !!(p && p.classList.contains('is-active')),
        src: f ? (f.getAttribute('src') || '') : '',
        barVisible: !!(document.querySelector('.science-bar') && document.querySelector('.science-bar').offsetHeight > 0)
      };
    },
    summaryVisible: function () { var s = $('#aiSummary'); return !!(s && !s.hidden); },
    // 채팅 입력창 상태(값은 담지 않습니다) — 태그·글자 수 상한·현재 높이·스크롤 여부
    composer: function () {
      var i = $('#chatText');
      if (!i) return null;
      return {
        tag: i.tagName.toLowerCase(),
        maxlength: i.maxLength,
        rows: i.rows,
        height: Math.round(i.getBoundingClientRect().height),
        scrollHeight: i.scrollHeight,
        overflowY: window.getComputedStyle(i).overflowY,
        focused: document.activeElement === i
      };
    },
    // 사진 첨부·말풍선 상태(사진 내용은 담지 않습니다)
    photo: function () {
      var chip = $('#photoChip');
      var imgs = document.querySelectorAll('.msg-photo img');
      return {
        pending: !!safeImage(pendingImage),
        chipVisible: !!(chip && !chip.hidden),
        bubbles: imgs.length
      };
    },
    // 화면 고정 상태 — 바깥 문서가 스크롤되지 않는지 확인용
    layout: function () {
      var app = $('#appRoot');
      var feed = $('#chatFeed');
      var dock = document.querySelector('.dock');
      return {
        docScroll: Math.round(window.scrollY || window.pageYOffset || 0),
        bodyOverflow: window.getComputedStyle(document.body).overflowY,
        appPos: app ? window.getComputedStyle(app).position : null,
        appHeight: app ? Math.round(app.getBoundingClientRect().height) : 0,
        dockHidden: dock ? window.getComputedStyle(dock).display === 'none' : null,
        appPadBottom: app ? Math.round(parseFloat(window.getComputedStyle(app).paddingBottom) || 0) : 0,
        appBottom: app ? Math.round(app.getBoundingClientRect().bottom) : 0,
        composerBottom: $('#formChat') ? Math.round($('#formChat').getBoundingClientRect().bottom) : 0,
        feedScrollable: feed ? feed.scrollHeight > feed.clientHeight : null,
        kb: document.documentElement.classList.contains('is-kb'),
        innerHeight: window.innerHeight,
        vvHeight: window.visualViewport ? Math.round(window.visualViewport.height) : null
      };
    },
    // iOS 폼 이동 바 억제 상태 — 채팅 입력 영역 태그와 패널 inert 여부(비밀값 없음)
    formAccessory: function () {
      var f = $('#formChat');
      var panels = {};
      PANEL_TABS.forEach(function (t) {
        var p = panelOf(t);
        panels[t] = p ? { inert: p.hasAttribute('inert'), active: p.classList.contains('is-active') } : null;
      });
      var lock = $('#lockScreen');
      var app = $('#appRoot');
      return {
        chatFormTag: f ? f.tagName.toLowerCase() : null,
        chatFormIsForm: f ? f.tagName === 'FORM' : null,
        sendBtnType: $('#btnChatSend') ? ($('#btnChatSend').getAttribute('type') || 'submit') : null,
        panels: panels,
        lockInert: lock ? lock.hasAttribute('inert') : null,
        appInert: app ? app.hasAttribute('inert') : null,
        assistableFields: (function () {
          var all = document.querySelectorAll('input:not([type="hidden"]):not([hidden]), textarea, select');
          var out = [];
          for (var i = 0; i < all.length; i++) {
            var n = all[i];
            if (!n.offsetParent && n.tagName !== 'BODY') continue;   // display:none 안쪽은 제외
            out.push(n.id || n.tagName.toLowerCase());
          }
          return out;
        })()
      };
    },
    // 실시간 동기화 상태(비밀값 없음) — 배포 검증에서 SSE 연결·하위 경로 반영을 확인합니다.
    sync: function () {
      var sse = $('#aiSse');
      var last = state.timeline.length ? state.timeline[state.timeline.length - 1] : null;
      return {
        chip: sse ? sse.dataset.state : null,
        text: $('#aiSseText') ? $('#aiSseText').textContent : '',
        updatedAt: state.updatedAt,
        timeline: state.timeline.length,
        lastWho: last ? String(last.who) : '',
        lastText: last ? String(last.text).slice(0, 80) : ''
      };
    },
    // @ 멘션 자동완성 상태(비밀값 없음) — 배포 검증에서 팝업 목록·선택 결과 확인용
    mention: function () { return Mention.state(); },
    // 답장 상태(비밀값 없음) — 배포 검증에서 ↩ 선택·미리보기 바·인용 박스 수를 확인합니다.
    reply: function () {
      var bar = $('#replyBar');
      var who = $('#replyBarWho');
      var txt = $('#replyBarText');
      var quotes = chatFeed ? chatFeed.querySelectorAll('.msg-quote').length : 0;
      var buttons = chatFeed ? chatFeed.querySelectorAll('.msg-reply-btn').length : 0;
      var withReplyTo = 0;
      state.timeline.forEach(function (m) { if (m.replyTo) withReplyTo += 1; });
      return {
        target: replyTarget ? { id: replyTarget.id, who: replyTarget.who, text: replyTarget.text } : null,
        barVisible: !!(bar && !bar.hidden),
        barWho: who ? who.textContent : '',
        barText: txt ? txt.textContent : '',
        buttons: buttons,
        quotes: quotes,
        withReplyTo: withReplyTo,
        flash: chatFeed ? chatFeed.querySelectorAll('.msg.is-flash').length : 0,
        toast: $('#chatToast') ? $('#chatToast').textContent : ''
      };
    },
    // 말풍선 메뉴(길게 누르기 · ⋯) 상태(비밀값 없음) — 배포 검증에서 메뉴·시트·선택 모드를 확인합니다.
    bubbleMenu: function () {
      var card = msgMenu ? msgMenu.querySelector('.msg-menu-card') : null;
      var r = card ? card.getBoundingClientRect() : null;
      var count = function (sel) { return chatFeed ? chatFeed.querySelectorAll(sel).length : 0; };
      return {
        open: menuIsOpen(),
        mode: msgMenu ? (msgMenu.dataset.mode || '') : '',
        id: msgMenuId,
        items: msgMenu ? msgMenu.querySelectorAll('.msg-menu-item').length : 0,
        buttons: count('.msg-menu-btn'),
        replyButtons: count('.msg-reply-btn'),
        replyVisible: (function () {
          var b = chatFeed ? chatFeed.querySelector('.msg-reply-btn') : null;
          return b ? window.getComputedStyle(b).display !== 'none' : null;
        })(),
        selecting: selectingId,
        selectBar: !!(selectBar && !selectBar.hidden),
        snippet: $('#msgMenuSnippet') ? $('#msgMenuSnippet').textContent : '',
        card: r ? { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) } : null,
        inView: r ? (r.left >= -1 && r.top >= -1 && r.right <= window.innerWidth + 1 && r.bottom <= window.innerHeight + 1) : false,
        toast: $('#chatToast') ? $('#chatToast').textContent : ''
      };
    },
    // 맨 아래로 스크롤(↓) 버튼 상태(비밀값 없음) — 노출·'새 글' 배지·위치(입력창·↩ 버튼과 겹침) 검증용
    jump: function () {
      var f = $('#chatFeed'), b = $('#btnJumpBottom'), badge = $('#chatJumpNew');
      if (!f || !b) return null;
      var r = b.getBoundingClientRect();
      var fr = f.getBoundingClientRect();
      var form = $('#formChat');
      var fm = form ? form.getBoundingClientRect() : null;
      function hit(a, c) {
        return !(a.bottom <= c.top + 0.5 || a.top >= c.bottom - 0.5 || a.right <= c.left + 0.5 || a.left >= c.right - 0.5);
      }
      // 화면에 보이는 말풍선들의 ↩ 버튼 중 ↓ 버튼과 겹치는 개수(가려지면 눌리지 않으므로 확인용)
      var replyHits = 0;
      var vis = b.offsetParent !== null;
      if (vis) {
        var btns = f.querySelectorAll('.msg-reply-btn');
        for (var i = 0; i < btns.length; i++) {
          var br = btns[i].getBoundingClientRect();
          if (br.width < 1 || br.bottom < fr.top || br.top > fr.bottom) continue;
          if (hit(r, br)) replyHits += 1;
        }
      }
      return {
        visible: vis,
        hiddenAttr: !!b.hidden,
        badge: !!(badge && !badge.hidden),
        label: b.getAttribute('aria-label') || '',
        gap: Math.round(f.scrollHeight - f.scrollTop - f.clientHeight),
        scrollTop: Math.round(f.scrollTop),
        scrollHeight: f.scrollHeight,
        clientHeight: f.clientHeight,
        feedHidden: !!f.hidden,
        wrapHidden: !!(chatWrap && chatWrap.hidden),
        rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
        feedRect: { top: Math.round(fr.top), bottom: Math.round(fr.bottom), left: Math.round(fr.left), right: Math.round(fr.right) },
        insideFeed: r.top >= fr.top - 0.5 && r.bottom <= fr.bottom + 0.5 && r.right <= fr.right + 0.5,
        composerTop: fm ? Math.round(fm.top) : null,
        gapToComposer: fm ? Math.round(fm.top - r.bottom) : null,
        overComposer: fm ? hit(r, fm) : null,
        replyHits: replyHits
      };
    },
    // 대상 칩 바 상태(비밀값 없음) — 가로 넘김·화살표 노출·현재 대상 검증용
    targets: function () {
      var w = pickTargetChips;
      if (!w) return null;
      var names = [];
      for (var i = 0; i < w.children.length; i++) names.push(w.children[i].dataset.target || '전체');
      var act = w.querySelector('.target-chip.is-active');
      var prev = $('#targetPrev');
      var next = $('#targetNext');
      return {
        names: names,
        count: names.length,
        active: act ? (act.dataset.target || '') : null,
        scrollLeft: Math.round(w.scrollLeft),
        scrollWidth: w.scrollWidth,
        clientWidth: w.clientWidth,
        canScroll: w.scrollWidth > w.clientWidth + 1,
        arrowShown: !!(prev && window.getComputedStyle(prev).visibility === 'visible'),
        prevDisabled: prev ? !!prev.disabled : null,
        nextDisabled: next ? !!next.disabled : null
      };
    },
    refresh: refreshNow,
    lastRefreshAt: function () { return lastRefreshAt; },
    ptr: function () {
      return {
        state: ptrEl ? ptrEl.dataset.state : null,
        text: ptrText ? ptrText.textContent : '',
        pull: ptrState.pull,
        busy: ptrState.busy
      };
    }
  };

  /* ------------------------------ 배포 버전 감시 ------------------------------ */

  // 배포해도 브라우저가 옛 index.html·app.js를 캐시해 두면 화면은 예전 동작 그대로일 수 있습니다
  // (예: Enter가 전송이 아니라 줄바꿈이던 버전). 서버의 version.json을 캐시 없이 읽어
  // 지금 실행 중인 버전과 다르면 상단에 '새 버전' 칩을 띄워, 한 번 눌러 새로고침하게 합니다.
  (function watchDeploy() {
    var mine = window.__PMR && window.__PMR.version;
    var chip = $('#versionChip');
    var seen = '';
    if (!mine || !chip) return;

    function check() {
      fetch('version.json?_=' + Date.now(), { cache: 'no-store' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (j) {
          if (!j || !j.version) return;
          seen = String(j.version);
          chip.hidden = seen === mine;
          if (!chip.hidden) chip.title = '새 버전(' + seen + ')이 배포됐어요 — 눌러서 새로고침';
        })
        .catch(function () { /* 오프라인 등은 조용히 넘어갑니다 */ });
    }

    chip.addEventListener('click', function () {
      var u = new URL(window.location.href);
      u.searchParams.set('_r', String(Date.now()).slice(-7));
      window.location.replace(u.toString());
    });

    window.__PMR.deploy = function () {
      return { mine: mine, seen: seen, stale: !!seen && seen !== mine, chipVisible: !chip.hidden };
    };
    check();
    setInterval(check, 600000);
    document.addEventListener('visibilitychange', function () { if (!document.hidden) check(); });
  })();
})();

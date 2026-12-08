'use strict';
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const state = { me: null, tracks: [], playlists: [], playingId: null, queue: [], queueIdx: -1, statRange: '14' };
const audio = new Audio();
let videoEl = null;

function msg(text) {
  const m = $('#msg'); m.textContent = text; m.classList.remove('hidden');
  setTimeout(() => m.classList.add('hidden'), 3500);
}
async function api(path, opts = {}) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'エラーが発生しました');
  return data;
}
const fmtDate = (ts) => { const d = new Date(ts); return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`; };

/* ticker */
(() => {
  const items = 'ONLY IN SQUAD WE TRUST ★ YOKOSUKA 046 ★ REAL NINJAZ ONLY ★ NO SQUAD NO PLAY ★ MONTHLY ¥500 ★ ';
  $$('[data-ticker]').forEach((el) => { el.textContent = items.repeat(2); });
})();

/* marquee titles: はみ出す場合だけ横スクロール */
function setupMarquees(root = document) {
  $$('.marquee', root).forEach((box) => {
    const inner = box.firstElementChild;
    if (!inner || inner.dataset.done) return;
    inner.dataset.done = '1';
    requestAnimationFrame(() => {
      if (inner.scrollWidth > box.clientWidth + 4) {
        const text = inner.textContent;
        inner.innerHTML = '';
        const a = document.createElement('span'); a.textContent = text;
        const gap = document.createElement('span'); gap.className = 'gap';
        const b = document.createElement('span'); b.textContent = text;
        inner.append(a, gap, b);
        inner.style.animationDuration = Math.max(9, text.length * 0.45) + 's';
        inner.classList.add('scrolling');
      }
    });
  });
}
function titleHTML(track, cls = '') {
  return `<div class="marquee title-row ${cls}"><span class="marquee-inner">${escapeHtml(track.title)}</span></div>`;
}
function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function badgesHTML(t) {
  let h = '';
  if (t.mediaType === 'video') h += ' <span class="badge badge-video">Video — 動画</span>';
  if (!t.published) h += ' <span class="badge badge-draft">Draft</span>';
  if (t.genre) h += ` <span class="badge badge-genre">${escapeHtml(t.genre)}</span>`;
  if (t.coverAnimated) h += ' <span class="badge badge-anim">動くジャケ写</span>';
  return h;
}
function coverHTML(t) {
  if (t.hasCover) return `<img class="cover" src="/covers/${t.id}" alt="">`;
  return `<div class="cover-placeholder">${t.mediaType === 'video' ? '🎬' : '♪'}</div>`;
}

/* ---------------- public view ---------------- */
async function loadPublic() {
  const { tracks } = await api('/api/tracks');
  state.tracks = tracks;
  renderPublic();
}
function renderPublic() {
  const q = ($('#publicSearch').value || '').toLowerCase();
  const list = state.tracks.filter((t) => t.title.toLowerCase().includes(q));
  $('#publicCount').textContent = `${state.tracks.length}曲`;
  $('#publicTracks').innerHTML = list.map((t) => `
    <article class="card" data-id="${t.id}">
      ${coverHTML(t)}
      ${titleHTML(t)}
      <div class="meta-row">${t.mediaType === 'video' ? '<span class="badge badge-video">Video</span> ' : ''}${escapeHtml(t.author)} / ${fmtDate(t.createdAt)} / <span class="${t.liked ? 'liked-heart' : ''}">♥</span> ${t.likeCount}</div>
      ${t.note ? `<p class="note-text">${escapeHtml(t.note)}</p>` : ''}
      <span class="members-chip">🔒 Members only — フル再生は会員だけ</span>
      <div class="small-row">
        <button class="btn-ghost" data-action="toggle-comments">コメントを見る（${t.commentCount}件）</button>
      </div>
      <div class="comments hidden" data-comments></div>
    </article>`).join('');
  setupMarquees($('#publicTracks'));
}
$('#publicSearch').addEventListener('input', renderPublic);

/* comments (読むのは誰でも) */
async function toggleComments(card, trackId, canPost) {
  const box = $('[data-comments]', card);
  const btn = $('[data-action="toggle-comments"]', card);
  if (!box.classList.contains('hidden')) {
    box.classList.add('hidden');
    if (btn) btn.textContent = btn.dataset.label || 'コメントを見る';
    return;
  }
  const { comments } = await api(`/api/tracks/${trackId}/comments`);
  box.innerHTML = comments.map((c) => `
    <div class="comment-item"><span class="cname">${escapeHtml(c.userName)}</span>${escapeHtml(c.body)}</div>`).join('')
    + (canPost ? `<form class="comment-form"><input placeholder="コメントを書く" required><button class="btn-primary small" type="submit">送る</button></form>`
                : `<p class="note">コメントを書くには会員ログインが必要です。</p>`);
  box.classList.remove('hidden');
  if (btn) { btn.dataset.label = btn.textContent; btn.textContent = '閉じる'; }
  const form = $('form', box);
  if (form) form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $('input', form);
    try {
      await api(`/api/tracks/${trackId}/comments`, { method: 'POST', body: JSON.stringify({ body: input.value }) });
      box.classList.add('hidden');
      toggleComments(card, trackId, canPost);
      refreshTracks();
    } catch (err) { msg(err.message); }
  });
}
document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-action="toggle-comments"]');
  if (!btn) return;
  const card = btn.closest('[data-id]');
  const canPost = !!(state.me && state.me.active);
  toggleComments(card, Number(card.dataset.id), canPost);
});

/* ---------------- auth ---------------- */
$('#tabLogin').addEventListener('click', () => switchAuthTab(true));
$('#tabRegister').addEventListener('click', () => switchAuthTab(false));
function switchAuthTab(login) {
  $('#tabLogin').classList.toggle('active', login);
  $('#tabRegister').classList.toggle('active', !login);
  $('#loginForm').classList.toggle('hidden', !login);
  $('#registerForm').classList.toggle('hidden', login);
}
$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  try {
    await api('/api/login', { method: 'POST', body: JSON.stringify({ email: fd.get('email'), password: fd.get('password') }) });
    await boot();
  } catch (err) { msg(err.message); }
});
$('#registerForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  try {
    await api('/api/register', {
      method: 'POST',
      body: JSON.stringify({
        name: fd.get('name'), email: fd.get('email'), password: fd.get('password'),
        inviteCode: fd.get('inviteCode') || undefined, agreeToFee: !!fd.get('agreeToFee'),
      }),
    });
    msg('登録しました');
    await boot();
  } catch (err) { msg(err.message); }
});
$('#logoutBtn').addEventListener('click', async () => {
  stopPlayback();
  await api('/api/logout', { method: 'POST' });
  state.me = null;
  await boot();
});

/* ---------------- app view ---------------- */
$$('.tab-btn').forEach((b) => b.addEventListener('click', () => {
  $$('.tab-btn').forEach((x) => x.classList.toggle('active', x === b));
  $$('.view').forEach((v) => v.classList.add('hidden'));
  $('#view-' + b.dataset.view).classList.remove('hidden');
  if (b.dataset.view === 'playlists') loadPlaylists();
  if (b.dataset.view === 'fee') loadFee();
  if (b.dataset.view === 'admin') loadAdmin();
}));

async function refreshTracks() {
  const { tracks } = await api('/api/tracks');
  state.tracks = tracks;
  if (state.me) renderAppTracks(); else renderPublic();
}

function renderAppTracks() {
  const q = ($('#appSearch').value || '').toLowerCase();
  const list = state.tracks.filter((t) => t.title.toLowerCase().includes(q));
  const hero = list[0];
  $('#heroTrack').innerHTML = hero ? heroHTML(hero) : '';
  $('#trackList').innerHTML = list.slice(1).map((t) => trackCardHTML(t)).join('');
  setupMarquees($('#view-tracks'));
}
$('#appSearch').addEventListener('input', renderAppTracks);

function heroHTML(t) {
  const isOwner = state.me.role === 'owner';
  if (t.mediaType === 'video') {
    return `<article class="hero-track-card ${state.playingId === t.id ? 'playing' : ''}" data-id="${t.id}">
      <span class="badge badge-genre">NEW DROP — VIDEO</span>
      <div class="newdrop-title">${escapeHtml(t.title)} 🎬</div>
      <div class="meta-row">${escapeHtml(t.author)} / ${fmtDate(t.createdAt)}</div>
      ${coverHTML(t)}
      <div data-media-slot></div>
      ${playBarHTML(t)}
      ${commentBigBtnHTML(t)}
      <div class="comments hidden" data-comments></div>
      ${smallRowHTML(t, isOwner)}
      <div class="hidden" data-playlist-picker></div>
    </article>`;
  }
  return `<article class="hero-track-card ${state.playingId === t.id ? 'playing' : ''}" data-id="${t.id}">
    ${coverHTML(t)}
    ${titleHTML(t, 'card-title')}
    <div class="meta-row">${escapeHtml(t.author)} / ${fmtDate(t.createdAt)} ${badgesHTML(t)}</div>
    ${t.note ? `<p class="note-text">${escapeHtml(t.note)}</p>` : ''}
    <div data-media-slot></div>
    ${playBarHTML(t)}
    ${commentBigBtnHTML(t)}
    <div class="comments hidden" data-comments></div>
    ${smallRowHTML(t, isOwner)}
    <div class="hidden" data-playlist-picker></div>
  </article>`;
}
function trackCardHTML(t) {
  const isOwner = state.me.role === 'owner';
  return `<article class="card ${state.playingId === t.id ? 'playing' : ''}" data-id="${t.id}">
    ${titleHTML(t, 'card-title')}
    <div class="meta-row">${badgesHTML(t)}</div>
    <div class="meta-row">${escapeHtml(t.author)} / ${fmtDate(t.createdAt)}</div>
    ${t.note ? `<p class="note-text">${escapeHtml(t.note)}</p>` : ''}
    ${coverHTML(t)}${t.mediaType === 'video' ? '<div data-media-slot></div>' : ''}
    ${playBarHTML(t)}
    ${t.hasCover ? commentBigBtnHTML(t) : ''}
    <div class="comments hidden" data-comments></div>
    ${smallRowHTML(t, isOwner)}
    <div class="hidden" data-playlist-picker></div>
  </article>`;
}
function playBarHTML(t) {
  const playing = state.playingId === t.id;
  return `<button class="play-bar ${playing ? 'playing' : ''}" data-action="play" data-id="${t.id}">${playing ? '❚❚ 一時停止' : '▶ 再生'}</button>`;
}
function commentBigBtnHTML(t) {
  return `<button class="comment-big-btn" data-action="toggle-comments">コメントする <span class="badge" style="background:rgba(0,0,0,.25)">${t.commentCount}件</span> コメントを見る</button>`;
}
function smallRowHTML(t, isOwner) {
  return `<div class="small-row">
    <button class="btn-ghost ${t.liked ? 'liked' : ''}" data-action="like" data-id="${t.id}">♥ ${t.likeCount}</button>
    ${t.hasCover ? '' : `<button class="btn-ghost" data-action="toggle-comments">コメント（${t.commentCount}）</button>`}
    <button class="btn-ghost" data-action="picker" data-id="${t.id}">リストに追加</button>
    ${isOwner ? `<button class="btn-ghost" data-action="edit" data-id="${t.id}">編集</button>
    <button class="btn-ghost danger" data-action="delete" data-id="${t.id}">削除</button>` : ''}
  </div>`;
}

/* ---------------- playback ---------------- */
function stopPlayback() {
  audio.pause();
  if (videoEl) { videoEl.pause(); videoEl.remove(); videoEl = null; }
  const dock = $('#videoDock'); if (dock) { dock.innerHTML = ''; dock.classList.add('hidden'); }
  state.playingId = null; state.queue = []; state.queueIdx = -1;
  $('#playerBar').classList.add('hidden');
  if (state.me) renderAppTracks();
}
async function playTrack(track, queue) {
  if (!state.me || !state.me.active) { msg('フル再生は会員限定です（月額500円）'); return; }
  if (state.playingId === track.id) { // toggle pause
    if (track.mediaType === 'video' && videoEl) { videoEl.paused ? videoEl.play() : videoEl.pause(); }
    else { audio.paused ? audio.play() : audio.pause(); }
    syncPlayUI(); return;
  }
  stopPlaybackSoft();
  api(`/api/tracks/${track.id}/play`, { method: 'POST' }).catch(() => {});
  state.playingId = track.id;
  state.queue = queue && queue.length ? queue : [track];
  state.queueIdx = state.queue.findIndex((t) => t.id === track.id);
  let src = `/media/${track.id}`;
  try { const r = await api(`/api/tracks/${track.id}/source`); if (r && r.url) src = r.url; } catch {}
  if (state.playingId !== track.id) return; // 取得中に別の曲へ切り替わった
  if (track.mediaType === 'video') {
    let card = document.querySelector(`[data-id="${track.id}"] [data-media-slot]`);
    if (card && card.getClientRects().length === 0) card = null; // 非表示の画面にある場合はドックで再生
    videoEl = document.createElement('video');
    videoEl.src = src; videoEl.controls = true; videoEl.playsInline = true;
    videoEl.setAttribute('controlslist', 'nodownload');
    videoEl.disablePictureInPicture = true;
    videoEl.poster = track.hasCover ? `/covers/${track.id}` : '';
    if (card) { card.innerHTML = ''; const wrap = document.createElement('div'); wrap.className = 'video-frame'; wrap.appendChild(videoEl); card.appendChild(wrap); }
    else { const dock = $('#videoDock'); dock.innerHTML = ''; dock.appendChild(videoEl); dock.classList.remove('hidden'); }
    videoEl.addEventListener('ended', playNext);
    videoEl.play().catch(() => {});
  } else {
    audio.src = src;
    audio.onended = playNext;
    audio.play().catch(() => {});
  }
  $('#playerTitle').textContent = track.title;
  $('#playerBar').classList.remove('hidden');
  syncPlayUI();
  updateMediaSession(track);
}
function stopPlaybackSoft() {
  audio.pause(); audio.removeAttribute('src');
  if (videoEl) { const slot = videoEl.closest('[data-media-slot]'); videoEl.pause(); videoEl.remove(); videoEl = null; if (slot) slot.innerHTML = ''; }
  const dock = $('#videoDock'); if (dock) { dock.innerHTML = ''; dock.classList.add('hidden'); }
}
function playNext() {
  if (state.queueIdx >= 0 && state.queueIdx < state.queue.length - 1) {
    playTrack(state.queue[state.queueIdx + 1], state.queue);
  } else stopPlayback();
}
function playPrev() {
  if (state.queueIdx > 0) playTrack(state.queue[state.queueIdx - 1], state.queue);
}

/* ------- Media Session: ロック画面・バックグラウンド再生用 ------- */
function updateMediaSession(track) {
  if (!('mediaSession' in navigator)) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.title,
      artist: 'YOKOSQUAD',
      album: 'YOKOSQUAD MEMBERS ONLY',
      artwork: track.hasCover ? [{ src: '/covers/' + track.id, sizes: '512x512' }] : [],
    });
  } catch {}
}
(function setupMediaSession() {
  if (!('mediaSession' in navigator)) return;
  const playCur = () => { if (videoEl) videoEl.play().catch(() => {}); else audio.play().catch(() => {}); };
  const pauseCur = () => { if (videoEl) videoEl.pause(); else audio.pause(); };
  try {
    navigator.mediaSession.setActionHandler('play', playCur);
    navigator.mediaSession.setActionHandler('pause', pauseCur);
    navigator.mediaSession.setActionHandler('previoustrack', playPrev);
    navigator.mediaSession.setActionHandler('nexttrack', playNext);
    navigator.mediaSession.setActionHandler('stop', stopPlayback);
  } catch {}
})();
function syncPlayUI() {
  $$('.play-bar').forEach((b) => {
    const id = Number(b.dataset.id);
    const isThis = id === state.playingId;
    const paused = isThis && ((state.tracks.find((t) => t.id === id)?.mediaType === 'video' ? (videoEl ? videoEl.paused : true) : audio.paused));
    b.classList.toggle('playing', isThis && !paused);
    b.textContent = isThis && !paused ? '❚❚ 一時停止' : '▶ 再生';
  });
  $('#playerToggle').textContent = (audio.paused && (!videoEl || videoEl.paused)) ? '▶' : '❚❚';
  if ('mediaSession' in navigator) {
    try { navigator.mediaSession.playbackState = !state.playingId ? 'none' : ((audio.paused && (!videoEl || videoEl.paused)) ? 'paused' : 'playing'); } catch {}
  }
}
audio.addEventListener('play', syncPlayUI);
audio.addEventListener('pause', syncPlayUI);
$('#playerToggle').addEventListener('click', () => {
  const t = state.tracks.find((x) => x.id === state.playingId);
  if (t) playTrack(t, state.queue);
});
$('#playerClose').addEventListener('click', stopPlayback);

document.addEventListener('click', async (e) => {
  const playBtn = e.target.closest('[data-action="play"]');
  if (playBtn) {
    const t = state.tracks.find((x) => x.id === Number(playBtn.dataset.id));
    if (t) playTrack(t, state.tracks);
    return;
  }
  const likeBtn = e.target.closest('[data-action="like"]');
  if (likeBtn) {
    try { await api(`/api/tracks/${likeBtn.dataset.id}/like`, { method: 'POST' }); refreshTracks(); }
    catch (err) { msg(err.message); }
    return;
  }
  const delBtn = e.target.closest('[data-action="delete"]');
  if (delBtn) {
    if (!confirm('この曲・動画を削除しますか？')) return;
    try { await api(`/api/tracks/${delBtn.dataset.id}`, { method: 'DELETE' }); msg('削除しました'); refreshTracks(); }
    catch (err) { msg(err.message); }
    return;
  }
  const editBtn = e.target.closest('[data-action="edit"]');
  if (editBtn) { openEdit(Number(editBtn.dataset.id)); return; }
  const pickBtn = e.target.closest('[data-action="picker"]');
  if (pickBtn) { togglePicker(pickBtn); return; }
});

/* ---------------- playlists ---------------- */
async function loadPlaylists() {
  const { playlists } = await api('/api/playlists');
  state.playlists = playlists;
  $('#playlistList').innerHTML = playlists.map((pl) => `
    <div class="playlist-block" data-pl="${pl.id}">
      <div class="row" style="justify-content:space-between">
        <h3>${escapeHtml(pl.name)}</h3>
        <span class="row">
          <button class="btn-ghost" data-pl-rename="${pl.id}">名前変更</button>
          <button class="btn-ghost danger" data-pl-delete="${pl.id}">削除</button>
        </span>
      </div>
      <div class="hidden small-row" data-rename-box>
        <input type="text" data-rename-input value="${escapeHtml(pl.name)}" placeholder="新しい名前">
        <button class="btn-primary small" data-rename-save="${pl.id}">保存</button>
        <button class="btn-ghost" data-rename-cancel>やめる</button>
      </div>
      ${pl.tracks.map((t, i) => `
        <div class="list-row"><span>${i + 1}. ${escapeHtml(t.title)}</span>
        <span class="row">
          <button class="btn-ghost" data-pl-play="${pl.id}" data-track="${t.id}">▶ 再生</button>
          <button class="btn-ghost" data-pl-remove="${pl.id}" data-track="${t.id}">外す</button>
        </span></div>`).join('') || '<p class="note">まだ曲がありません</p>'}
    </div>`).join('');
}
$('#playlistForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try { await api('/api/playlists', { method: 'POST', body: JSON.stringify({ name: $('#playlistName').value }) }); $('#playlistName').value = ''; loadPlaylists(); }
  catch (err) { msg(err.message); }
});
async function togglePicker(btn) {
  const card = btn.closest('article[data-id]');
  const box = card && $('[data-playlist-picker]', card);
  if (!box) return;
  if (!box.classList.contains('hidden')) { box.classList.add('hidden'); return; }
  let playlists;
  try { ({ playlists } = await api('/api/playlists')); }
  catch (err) { msg(err.message); return; }
  state.playlists = playlists;
  box.innerHTML = `<div class="small-row">${playlists.map((pl) => `<button class="btn-ghost" data-add-to="${pl.id}">${escapeHtml(pl.name)}に追加</button>`).join('')}<button class="btn-ghost" data-add-new>＋新規リスト</button></div>
  <div class="hidden small-row" data-new-box>
    <input type="text" data-new-input placeholder="新しいリスト名">
    <button class="btn-primary small" data-new-create>作成して追加</button>
  </div>`;
  box.classList.remove('hidden');
  $$('[data-add-to]', box).forEach((b) => b.addEventListener('click', async () => {
    try { await api(`/api/playlists/${b.dataset.addTo}/items`, { method: 'POST', body: JSON.stringify({ trackId: Number(card.dataset.id) }) }); msg('リストに追加しました'); box.classList.add('hidden'); }
    catch (err) { msg(err.message); }
  }));
  $('[data-add-new]', box).addEventListener('click', () => {
    const nb = $('[data-new-box]', box);
    nb.classList.remove('hidden');
    $('[data-new-input]', box).focus();
  });
  $('[data-new-create]', box).addEventListener('click', async () => {
    const name = $('[data-new-input]', box).value.trim();
    if (!name) { msg('リスト名を入力してください'); return; }
    try {
      const r = await api('/api/playlists', { method: 'POST', body: JSON.stringify({ name }) });
      await api(`/api/playlists/${r.id}/items`, { method: 'POST', body: JSON.stringify({ trackId: Number(card.dataset.id) }) });
      msg('リストを作成して追加しました'); box.classList.add('hidden');
    } catch (err) { msg(err.message); }
  });
}
document.addEventListener('click', async (e) => {
  const ren = e.target.closest('[data-pl-rename]');
  if (ren) {
    const block = ren.closest('[data-pl]');
    const box = block && block.querySelector('[data-rename-box]');
    if (box) { box.classList.toggle('hidden'); const inp = box.querySelector('[data-rename-input]'); if (inp && !box.classList.contains('hidden')) inp.focus(); }
    return;
  }
  const rsave = e.target.closest('[data-rename-save]');
  if (rsave) {
    const block = rsave.closest('[data-pl]');
    const inp = block && block.querySelector('[data-rename-input]');
    const name = inp ? inp.value.trim() : '';
    if (!name) { msg('名前を入力してください'); return; }
    try { await api(`/api/playlists/${rsave.dataset.renameSave}`, { method: 'PATCH', body: JSON.stringify({ name }) }); msg('名前を変更しました'); loadPlaylists(); }
    catch (err) { msg(err.message); }
    return;
  }
  const rcancel = e.target.closest('[data-rename-cancel]');
  if (rcancel) { const box = rcancel.closest('[data-rename-box]'); if (box) box.classList.add('hidden'); return; }
  const del = e.target.closest('[data-pl-delete]');
  if (del) {
    if (!del.dataset.armed) {
      del.dataset.armed = '1'; del.textContent = '本当に削除？';
      setTimeout(() => { delete del.dataset.armed; del.textContent = '削除'; }, 2600);
      return;
    }
    try { await api(`/api/playlists/${del.dataset.plDelete}`, { method: 'DELETE' }); msg('リストを削除しました'); loadPlaylists(); }
    catch (err) { msg(err.message); }
    return;
  }
  const rem = e.target.closest('[data-pl-remove]');
  if (rem) { await api(`/api/playlists/${rem.dataset.plRemove}/items`, { method: 'DELETE', body: JSON.stringify({ trackId: Number(rem.dataset.track) }) }); loadPlaylists(); return; }
  const play = e.target.closest('[data-pl-play]');
  if (play) {
    const pl = state.playlists.find((x) => x.id === Number(play.dataset.plPlay));
    const t = pl && pl.tracks.find((x) => x.id === Number(play.dataset.track));
    if (t) playTrack(t, pl.tracks);
  }
});

/* ---------------- upload / edit ---------------- */
$('#uploadForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  fd.set('published', fd.get('published') ? '1' : '0');
  msg('アップロード中…大きな動画は時間がかかります');
  try {
    const res = await fetch('/api/upload', { method: 'POST', body: fd });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'アップロードに失敗しました');
    msg('投稿しました'); e.target.reset(); refreshTracks();
  } catch (err) { msg(err.message); }
});
function openEdit(id) {
  const t = state.tracks.find((x) => x.id === id);
  if (!t) return;
  const f = $('#editForm');
  f.querySelector('[name="id"]').value = t.id;
  f.querySelector('[name="title"]').value = t.title;
  f.querySelector('[name="genre"]').value = t.genre || '';
  f.querySelector('[name="note"]').value = t.note || '';
  f.querySelector('[name="published"]').checked = !!t.published;
  f.querySelector('[name="removeCover"]').checked = false;
  $('#editModal').classList.remove('hidden');
}
$('#editCancel').addEventListener('click', () => $('#editModal').classList.add('hidden'));
$('#editForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const id = fd.get('id');
  try {
    if (fd.get('cover') && fd.get('cover').size > 0 || fd.get('removeCover')) {
      fd.set('published', fd.get('published') ? '1' : '0');
      fd.set('removeCover', fd.get('removeCover') ? '1' : '0');
      const res = await fetch(`/api/tracks/${id}`, { method: 'PATCH', body: fd });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '保存に失敗しました');
    } else {
      await api(`/api/tracks/${id}`, { method: 'PATCH', body: JSON.stringify({ title: fd.get('title'), genre: fd.get('genre'), note: fd.get('note'), published: !!fd.get('published') }) });
    }
    $('#editModal').classList.add('hidden'); msg('保存しました'); refreshTracks();
  } catch (err) { msg(err.message); }
});

/* ---------------- fee ---------------- */
async function loadFee() {
  const { payments, paidUntil, active } = await api('/api/my/payments');
  $('#feeStatus').textContent = state.me.role === 'owner'
    ? 'オーナーは会員費免除です。'
    : active ? `現在の状態：支払い済み（有効）— ${fmtDate(paidUntil)} まで` : '現在の状態：未確認（フル再生は入金確認後）';
  $('#paymentHistory').innerHTML = payments.map((p) => `
    <div class="list-row"><span>${escapeHtml(p.label)} ¥${p.amount}</span><span>${p.status === 'paid' ? '確認済み' : p.status === 'reported' ? '申告済み・確認待ち' : '確認待ち'}</span></div>`).join('') || '<p class="note">履歴なし</p>';
}
$('#reportPayBtn').addEventListener('click', async () => {
  try { await api('/api/my/payments/report', { method: 'POST' }); msg('申告しました。オーナーの確認をお待ちください'); loadFee(); }
  catch (err) { msg(err.message); }
});
$('#passwordForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  try {
    await api('/api/me/password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword: fd.get('currentPassword'), newPassword: fd.get('newPassword') }),
    });
    msg('パスワードを変更しました'); e.target.reset();
  } catch (err) { msg(err.message); }
});

/* ---------------- admin ---------------- */
function renderStats(stats) {
  const month = stats.granularity === 'month';
  const fmtLong = (k) => month ? `${k.slice(0, 4)}年${Number(k.slice(5))}月` : `${Number(k.slice(5, 7))}/${Number(k.slice(8))}`;
  const fmtShort = (k) => month ? `${k.slice(2, 4)}/${Number(k.slice(5))}` : `${Number(k.slice(5, 7))}/${Number(k.slice(8))}`;
  $('#adminStats').innerHTML = stats.stats.map((s) => {
    const max = Math.max(1, ...s.days);
    const bars = s.days.map((c, i) => `<div class="stat-bar" style="height:${Math.max(8, Math.round(c / max * 100))}%" title="${fmtLong(stats.days[i])}: ${c}回"></div>`).join('');
    const labels = stats.days.map((k, i) => {
      const show = month
        ? (stats.days.length <= 24 || i % 3 === 0 || i === stats.days.length - 1)
        : (Number(k.slice(8)) === 1 || i % 7 === 0 || i === stats.days.length - 1);
      return `<span>${show ? fmtShort(k) : ''}</span>`;
    }).join('');
    return `<div class="stat-item">
      <div class="stat-head"><span>${s.mediaType === 'video' ? '🎬 ' : '♪ '}${escapeHtml(s.title)}</span><span class="stat-total">${s.total}回</span></div>
      <div class="stat-bars">${bars}</div>
      <div class="stat-labels">${labels}</div>
      <div class="stat-days">${s.days.map((c, i) => `${fmtLong(stats.days[i])}: ${c}回`).join(' ・ ')}</div>
    </div>`;
  }).join('') || '<p class="note">曲・動画がありません</p>';
  $$('[data-stat-range]').forEach((b) => {
    b.classList.toggle('active', b.dataset.statRange === state.statRange);
    b.onclick = async () => {
      state.statRange = b.dataset.statRange;
      try { renderStats(await api('/api/admin/stats?range=' + state.statRange)); }
      catch (err) { msg(err.message); }
    };
  });
}

async function loadAdmin() {
  const [pay, mem, inv, stats] = await Promise.all([api('/api/admin/payments'), api('/api/admin/members'), api('/api/admin/invites'), api('/api/admin/stats?range=' + state.statRange)]);
  renderStats(stats);
  $('#adminPayments').innerHTML = pay.payments.map((p) => `
    <div class="list-row"><span>${escapeHtml(p.user_name)} / ${escapeHtml(p.label)} ¥${p.amount} — ${p.status === 'paid' ? '確認済み' : p.status === 'reported' ? '申告あり' : '確認待ち'}</span>
    ${p.status !== 'paid' ? `<button class="btn-primary small" data-confirm="${p.id}">入金確認（1か月有効化）</button>` : ''}</div>`).join('') || '<p class="note">申告なし</p>';
  $('#adminMembers').innerHTML = mem.members.map((m) => `
    <div class="list-row"><span>${escapeHtml(m.name)}（${escapeHtml(m.email)}）— ${m.role === 'owner' ? 'オーナー' : m.status === 'suspended' ? '停止中' : (Number(m.paid_until) > Date.now() ? `有効 〜${fmtDate(Number(m.paid_until))}` : '未払い')}</span>
    ${m.role !== 'owner' ? `<span class="row">
      ${m.status === 'suspended' ? `<button class="btn-ghost" data-member="resume" data-id="${m.id}">再開</button>` : `<button class="btn-ghost" data-member="suspend" data-id="${m.id}">停止</button>`}
      <button class="btn-ghost danger" data-member="remove" data-id="${m.id}">削除</button></span>` : ''}</div>`).join('');
  $('#adminInvites').innerHTML = inv.invites.map((i) => `
    <div class="list-row"><span>${escapeHtml(i.code)} — ${i.used_by ? '使用済み' : i.revoked ? '取消済み' : '未使用'}</span>
    ${!i.used_by && !i.revoked ? `<button class="btn-ghost danger" data-revoke="${escapeHtml(i.code)}">取り消す</button>` : ''}</div>`).join('') || '<p class="note">招待コードなし</p>';
  $$('[data-confirm]').forEach((b) => b.addEventListener('click', async () => {
    await api(`/api/admin/payments/${b.dataset.confirm}/confirm`, { method: 'POST' }); msg('入金を確認しました'); loadAdmin();
  }));
  $$('[data-member]').forEach((b) => b.addEventListener('click', async () => {
    if (b.dataset.member === 'remove' && !confirm('会員を削除しますか？')) return;
    await api(`/api/admin/members/${b.dataset.id}/${b.dataset.member}`, { method: 'POST' }); loadAdmin();
  }));
  $$('[data-revoke]').forEach((b) => b.addEventListener('click', async () => {
    await api(`/api/admin/invites/${encodeURIComponent(b.dataset.revoke)}/revoke`, { method: 'POST' }); loadAdmin();
  }));
}
$('#createInviteBtn').addEventListener('click', async () => {
  const r = await api('/api/admin/invites', { method: 'POST' });
  msg(`招待コード: ${r.code}`); loadAdmin();
});

/* ---------------- boot ---------------- */
async function boot() {
  const { user } = await api('/api/me');
  state.me = user;
  if (!user) {
    $('#publicView').classList.remove('hidden');
    $('#appView').classList.add('hidden');
    await loadPublic();
    return;
  }
  $('#publicView').classList.add('hidden');
  $('#appView').classList.remove('hidden');
  $('#meName').textContent = user.name;
  $('#meChip').textContent = user.role === 'owner' ? 'オーナー' : user.active ? '会員・有効' : '会員・未確認';
  $('#unpaidBanner').classList.toggle('hidden', user.role === 'owner' || user.active);
  $$('.owner-only').forEach((el) => el.classList.toggle('hidden', user.role !== 'owner'));
  await refreshTracks();
}
boot().catch((e) => msg(e.message));

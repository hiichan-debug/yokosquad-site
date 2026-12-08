'use strict';
/*
 * YOKOSQUAD MEMBERS ONLY — セルフホスト版サーバー
 * 依存ライブラリなし (Node.js 標準モジュールのみ / node:sqlite 使用)
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const MONTHLY_FEE = 500;
const AUDIO_MAX = 12 * 1024 * 1024;        // 12MB
const VIDEO_MAX = 2 * 1024 * 1024 * 1024;  // 2GB
const COVER_MAX = 10 * 1024 * 1024;        // 10MB

/* ---------------- DB ---------------- */
const db = new DatabaseSync(path.join(DATA_DIR, 'app.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    email TEXT UNIQUE NOT NULL,
    pass_hash TEXT NOT NULL,
    salt TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member',      -- owner | member
    status TEXT NOT NULL DEFAULT 'active',    -- active | suspended
    paid_until INTEGER DEFAULT 0,             -- epoch ms
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS invites (
    code TEXT PRIMARY KEY,
    created_by INTEGER NOT NULL,
    used_by INTEGER,
    revoked INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS tracks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    genre TEXT DEFAULT '',
    note TEXT DEFAULT '',
    media_type TEXT NOT NULL,                 -- audio | video
    file_name TEXT NOT NULL,
    mime TEXT NOT NULL,
    cover_name TEXT,
    cover_mime TEXT,
    cover_animated INTEGER NOT NULL DEFAULT 0,
    published INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS likes (
    track_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    PRIMARY KEY (track_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    track_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS plays (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    track_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    played_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    amount INTEGER NOT NULL DEFAULT 500,
    label TEXT DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',   -- pending | reported | paid
    created_at INTEGER NOT NULL,
    reported_at INTEGER,
    confirmed_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS playlists (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS playlist_items (
    playlist_id INTEGER NOT NULL,
    track_id INTEGER NOT NULL,
    position INTEGER NOT NULL,
    PRIMARY KEY (playlist_id, track_id)
  );
`);

/* ---------------- media URL signing ---------------- */
const SECRET_PATH = path.join(DATA_DIR, 'media-secret.key');
let MEDIA_SECRET;
try { MEDIA_SECRET = fs.readFileSync(SECRET_PATH, 'utf8').trim(); }
catch { MEDIA_SECRET = crypto.randomBytes(32).toString('hex'); try { fs.writeFileSync(SECRET_PATH, MEDIA_SECRET); } catch {} }
function signMedia(userId, trackId, exp) {
  return crypto.createHmac('sha256', MEDIA_SECRET).update(userId + '.' + trackId + '.' + exp).digest('base64url').slice(0, 32);
}

/* ---------------- auth helpers ---------------- */
function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}
function createUser(name, email, password, role) {
  const salt = crypto.randomBytes(16).toString('hex');
  const info = db.prepare(
    'INSERT INTO users (name, email, pass_hash, salt, role, created_at) VALUES (?,?,?,?,?,?)'
  ).run(name, email, hashPassword(password, salt), salt, role, Date.now());
  return Number(info.lastInsertRowid);
}
function verifyPassword(user, password) {
  const a = Buffer.from(hashPassword(password, user.salt), 'hex');
  const b = Buffer.from(user.pass_hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function getSessionUser(req) {
  const m = /(?:^|;\s*)session=([a-f0-9]+)/.exec(req.headers.cookie || '');
  if (!m) return null;
  const row = db.prepare(
    'SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?'
  ).get(m[1]);
  return row || null;
}
function startSession(res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token, user_id, created_at) VALUES (?,?,?)')
    .run(token, userId, Date.now());
  res.setHeader('Set-Cookie', `session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=2592000`);
}
function isActiveMember(user) {
  if (!user) return false;
  if (user.role === 'owner') return true;
  if (user.status !== 'active') return false;
  return Number(user.paid_until) > Date.now();
}

/* ---------------- small helpers ---------------- */
function sendJSON(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}
function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
async function readJSON(req) {
  const text = await readBody(req);
  try { return JSON.parse(text || '{}'); } catch { return {}; }
}
const EXT_MIME = {
  '.m4a': 'audio/mp4', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
  '.ogg': 'audio/ogg', '.aac': 'audio/aac', '.flac': 'audio/flac',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.webp': 'image/webp', '.gif': 'image/gif',
};
function resolveMime(filename, contentType) {
  if (contentType && contentType !== 'application/octet-stream') return contentType;
  return EXT_MIME[path.extname(filename || '').toLowerCase()] || contentType || '';
}
function detectAnimated(buf) {
  // GIF: 複数の GCE (0x21 0xF9) / WebP: ANIM チャンク / APNG: acTL チャンク
  if (buf.length > 3 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
    let count = 0;
    for (let i = 0; i + 1 < buf.length; i++) if (buf[i] === 0x21 && buf[i + 1] === 0xf9) count++;
    return count > 1;
  }
  if (buf.includes(Buffer.from('ANIM'))) return true;
  if (buf.includes(Buffer.from('acTL'))) return true;
  return false;
}

/* ---------------- streaming multipart parser ----------------
 * ファイルパートはディスクへ直接ストリーム書き込みする (メモリに全量を載せない)。
 * handlers: onField(name, value), onFile(name, filename, contentType) -> {stream, maxBytes} | null
 */
function parseMultipart(req, handlers) {
  return new Promise((resolve, reject) => {
    const ct = req.headers['content-type'] || '';
    const bm = /boundary=(?:"([^"]+)"|([^;]+))/.exec(ct);
    if (!bm) return reject(new Error('no boundary'));
    const boundary = Buffer.from('--' + (bm[1] || bm[2]));
    let buf = Buffer.alloc(0);
    let state = 'preamble'; // preamble | headers | body | done
    let part = null;        // { name, filename, contentType, fileStream, fileBytes, fieldChunks, tooBig }
    const results = { fields: {}, files: {} };
    const streamDone = [];

    function endPart() {
      if (!part) return;
      if (part.fileStream) {
        streamDone.push(new Promise((res2) => {
          part.fileStream.once('finish', res2);
          part.fileStream.once('error', res2);
        }));
        part.fileStream.end();
        results.files[part.name] = {
          filename: part.filename, contentType: part.contentType,
          size: part.fileBytes, path: part.filePath, tooBig: part.tooBig,
        };
      } else {
        results.fields[part.name] = Buffer.concat(part.fieldChunks).toString('utf8');
      }
      part = null;
    }
    function startPart(headersText) {
      const disp = /content-disposition:\s*form-data;[^\n]*/i.exec(headersText)?.[0] || '';
      const name = /name="([^"]*)"/.exec(disp)?.[1] || '';
      const filename = /filename="([^"]*)"/.exec(disp)?.[1];
      const contentType = /content-type:\s*([^\r\n]+)/i.exec(headersText)?.[1]?.trim() || '';
      part = { name, filename, contentType, fieldChunks: [], fileBytes: 0, tooBig: false };
      if (filename !== undefined && filename !== '') {
        const target = handlers.onFile(name, filename, contentType);
        if (target) {
          part.fileStream = target.stream;
          part.filePath = target.path;
          part.maxBytes = target.maxBytes;
        } else {
          part.fileStream = null; // 破棄
          part.discard = true;
        }
      }
    }
    function writeBody(chunk) {
      if (!part) return;
      if (part.filename !== undefined && part.filename !== '') {
        if (part.discard) return;
        part.fileBytes += chunk.length;
        if (part.maxBytes && part.fileBytes > part.maxBytes) { part.tooBig = true; return; }
        part.fileStream.write(chunk);
      } else {
        part.fieldChunks.push(chunk);
      }
    }
    function processBuffer(final) {
      for (;;) {
        if (state === 'preamble') {
          const idx = buf.indexOf(boundary);
          if (idx === -1) { if (final) state = 'done'; return; }
          buf = buf.subarray(idx + boundary.length);
          state = 'afterBoundary';
        } else if (state === 'afterBoundary') {
          if (buf.length < 2) { if (final) state = 'done'; return; }
          if (buf[0] === 0x2d && buf[1] === 0x2d) { state = 'done'; return; } // "--" 終端
          if (buf[0] === 0x0d && buf[1] === 0x0a) buf = buf.subarray(2);
          state = 'headers';
        } else if (state === 'headers') {
          const idx = buf.indexOf('\r\n\r\n');
          if (idx === -1) return;
          startPart(buf.subarray(0, idx).toString('utf8'));
          buf = buf.subarray(idx + 4);
          state = 'body';
        } else if (state === 'body') {
          const marker = Buffer.concat([Buffer.from('\r\n'), boundary]);
          const idx = buf.indexOf(marker);
          if (idx === -1) {
            // 境界が跨ぐ可能性に備えて末尾を残す
            const keep = marker.length;
            if (buf.length > keep) { writeBody(buf.subarray(0, buf.length - keep)); buf = buf.subarray(buf.length - keep); }
            return;
          }
          writeBody(buf.subarray(0, idx));
          buf = buf.subarray(idx + marker.length);
          endPart();
          state = 'afterBoundary';
        } else {
          return;
        }
      }
    }
    req.on('data', (chunk) => { buf = Buffer.concat([buf, chunk]); processBuffer(false); });
    req.on('end', async () => {
      processBuffer(true); endPart();
      await Promise.all(streamDone); // ディスク書き込み完了を待ってから返す
      resolve(results);
    });
    req.on('error', reject);
  });
}

/* ---------------- media serving (Range対応) ---------------- */
function serveFileWithRange(req, res, filePath, mime) {
  let stat;
  try { stat = fs.statSync(filePath); } catch { res.writeHead(404); return res.end('not found'); }
  const range = req.headers.range;
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    if (m) {
      let start = m[1] === '' ? 0 : parseInt(m[1], 10);
      let end = m[2] === '' ? stat.size - 1 : parseInt(m[2], 10);
      if (m[1] === '' && m[2] !== '') { start = Math.max(0, stat.size - parseInt(m[2], 10)); end = stat.size - 1; }
      if (start >= stat.size) { res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }); return res.end(); }
      end = Math.min(end, stat.size - 1);
      res.writeHead(206, {
        'Content-Type': mime, 'Content-Length': end - start + 1,
        'Content-Range': `bytes ${start}-${end}/${stat.size}`, 'Accept-Ranges': 'bytes',
      });
      return fs.createReadStream(filePath, { start, end }).pipe(res);
    }
  }
  res.writeHead(200, { 'Content-Type': mime, 'Content-Length': stat.size, 'Accept-Ranges': 'bytes' });
  fs.createReadStream(filePath).pipe(res);
}

function publicTrack(row, user) {
  const likeCount = db.prepare('SELECT COUNT(*) c FROM likes WHERE track_id = ?').get(row.id).c;
  const commentCount = db.prepare('SELECT COUNT(*) c FROM comments WHERE track_id = ?').get(row.id).c;
  const liked = user ? !!db.prepare('SELECT 1 FROM likes WHERE track_id = ? AND user_id = ?').get(row.id, user.id) : false;
  return {
    id: row.id, title: row.title, genre: row.genre, note: row.note,
    mediaType: row.media_type, coverAnimated: !!row.cover_animated,
    hasCover: !!row.cover_name, published: !!row.published,
    author: 'YOKOSQUAD', likeCount, commentCount, liked,
    createdAt: row.created_at,
  };
}

/* ---------------- API ---------------- */
async function handleApi(req, res, url) {
  const user = getSessionUser(req);
  const p = url.pathname;

  /* --- auth --- */
  if (p === '/api/register' && req.method === 'POST') {
    const { name, email, password, inviteCode, agreeToFee } = await readJSON(req);
    if (!name || !email || !password) return sendJSON(res, 400, { error: '名前・メール・パスワードが必要です' });
    if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) return sendJSON(res, 400, { error: 'そのメールは登録済みです' });
    const isFirst = db.prepare('SELECT COUNT(*) c FROM users').get().c === 0;
    if (!isFirst && !agreeToFee) return sendJSON(res, 400, { error: `月額${MONTHLY_FEE}円への同意が必要です` });
    let invite = null;
    if (inviteCode) {
      invite = db.prepare('SELECT * FROM invites WHERE code = ? AND used_by IS NULL AND revoked = 0').get(inviteCode);
      if (!invite) return sendJSON(res, 400, { error: '招待コードが無効です' });
    }
    const id = createUser(name, email, password, isFirst ? 'owner' : 'member');
    if (invite) db.prepare('UPDATE invites SET used_by = ? WHERE code = ?').run(id, inviteCode);
    if (!isFirst) {
      db.prepare('INSERT INTO payments (user_id, amount, label, status, created_at) VALUES (?,?,?, ?,?)')
        .run(id, MONTHLY_FEE, '初月分', 'pending', Date.now());
    }
    startSession(res, id);
    return sendJSON(res, 200, { ok: true, role: isFirst ? 'owner' : 'member' });
  }
  if (p === '/api/login' && req.method === 'POST') {
    const { email, password } = await readJSON(req);
    const u = db.prepare('SELECT * FROM users WHERE email = ?').get(email || '');
    if (!u || !verifyPassword(u, password || '')) return sendJSON(res, 401, { error: 'メールまたはパスワードが違います' });
    if (u.status === 'suspended') return sendJSON(res, 403, { error: 'このアカウントは停止中です' });
    startSession(res, u.id);
    return sendJSON(res, 200, { ok: true });
  }
  if (p === '/api/logout' && req.method === 'POST') {
    const m = /(?:^|;\s*)session=([a-f0-9]+)/.exec(req.headers.cookie || '');
    if (m) db.prepare('DELETE FROM sessions WHERE token = ?').run(m[1]);
    res.setHeader('Set-Cookie', 'session=; HttpOnly; Path=/; Max-Age=0');
    return sendJSON(res, 200, { ok: true });
  }
  if (p === '/api/me' && req.method === 'GET') {
    if (!user) return sendJSON(res, 200, { user: null, monthlyFeeYen: MONTHLY_FEE });
    return sendJSON(res, 200, {
      monthlyFeeYen: MONTHLY_FEE,
      user: {
        id: user.id, name: user.name, email: user.email, role: user.role,
        status: user.status, active: isActiveMember(user),
        paidUntil: user.role === 'owner' ? null : Number(user.paid_until),
      },
    });
  }
  if (p === '/api/me/password' && req.method === 'POST') {
    if (!user) return sendJSON(res, 401, { error: 'ログインが必要です' });
    const { currentPassword, newPassword } = await readJSON(req);
    if (!verifyPassword(user, currentPassword || '')) return sendJSON(res, 400, { error: '今のパスワードが違います' });
    if (!newPassword || String(newPassword).length < 8) return sendJSON(res, 400, { error: '新しいパスワードは8文字以上にしてください' });
    const salt = crypto.randomBytes(16).toString('hex');
    db.prepare('UPDATE users SET pass_hash = ?, salt = ? WHERE id = ?')
      .run(hashPassword(String(newPassword), salt), salt, user.id);
    // Keep the current session; sign out every other session for this user.
    const m = /(?:^|;\\s*)session=([a-f0-9]+)/.exec(req.headers.cookie || '');
    if (m) db.prepare('DELETE FROM sessions WHERE user_id = ? AND token != ?').run(user.id, m[1]);
    else db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
    return sendJSON(res, 200, { ok: true });
  }

  /* --- tracks: public list --- */
  if (p === '/api/tracks' && req.method === 'GET') {
    const rows = user && user.role === 'owner'
      ? db.prepare('SELECT * FROM tracks ORDER BY created_at DESC').all()
      : db.prepare('SELECT * FROM tracks WHERE published = 1 ORDER BY created_at DESC').all();
    return sendJSON(res, 200, { tracks: rows.map((r) => publicTrack(r, user)), canPlay: isActiveMember(user) });
  }

  /* --- comments: 読むのは誰でも / 書くのは有効会員のみ --- */
  const cm = /^\/api\/tracks\/(\d+)\/comments$/.exec(p);
  if (cm && req.method === 'GET') {
    const rows = db.prepare(
      'SELECT c.*, u.name AS user_name FROM comments c JOIN users u ON u.id = c.user_id WHERE c.track_id = ? ORDER BY c.created_at ASC'
    ).all(Number(cm[1]));
    return sendJSON(res, 200, { comments: rows.map((r) => ({ id: r.id, body: r.body, userName: r.user_name, createdAt: r.created_at })) });
  }
  if (cm && req.method === 'POST') {
    if (!isActiveMember(user)) return sendJSON(res, 403, { error: 'コメントは有効な会員のみ可能です' });
    const { body } = await readJSON(req);
    if (!body || !body.trim()) return sendJSON(res, 400, { error: 'コメントが空です' });
    const info = db.prepare('INSERT INTO comments (track_id, user_id, body, created_at) VALUES (?,?,?,?)')
      .run(Number(cm[1]), user.id, body.trim(), Date.now());
    return sendJSON(res, 200, { ok: true, id: Number(info.lastInsertRowid) });
  }

  /* --- like --- */
  const lm = /^\/api\/tracks\/(\d+)\/like$/.exec(p);
  if (lm && req.method === 'POST') {
    if (!isActiveMember(user)) return sendJSON(res, 403, { error: 'いいねは有効な会員のみ可能です' });
    const trackId = Number(lm[1]);
    const exists = db.prepare('SELECT 1 FROM likes WHERE track_id = ? AND user_id = ?').get(trackId, user.id);
    if (exists) db.prepare('DELETE FROM likes WHERE track_id = ? AND user_id = ?').run(trackId, user.id);
    else db.prepare('INSERT INTO likes (track_id, user_id) VALUES (?,?)').run(trackId, user.id);
    return sendJSON(res, 200, { ok: true, liked: !exists });
  }

  /* --- play count: 再生開始を記録（有効会員のみ） --- */
  const pm = /^\/api\/tracks\/(\d+)\/play$/.exec(p);
  if (pm && req.method === 'POST') {
    if (!isActiveMember(user)) return sendJSON(res, 403, { error: 'フル再生は会員限定です' });
    db.prepare('INSERT INTO plays (track_id, user_id, played_at) VALUES (?,?,?)')
      .run(Number(pm[1]), user.id, Date.now());
    return sendJSON(res, 200, { ok: true });
  }

  /* --- signed media URL: 本人専用・2時間で失効（URLの共有・直リンク防止） --- */
  const sm = /^\/api\/tracks\/(\d+)\/source$/.exec(p);
  if (sm && req.method === 'GET') {
    if (!isActiveMember(user)) return sendJSON(res, 403, { error: 'フル再生は会員限定です' });
    const track = db.prepare('SELECT id FROM tracks WHERE id = ?').get(Number(sm[1]));
    if (!track) return sendJSON(res, 404, { error: 'not found' });
    const exp = Date.now() + 2 * 60 * 60 * 1000;
    return sendJSON(res, 200, { url: '/media/' + track.id + '?u=' + user.id + '&e=' + exp + '&s=' + signMedia(user.id, track.id, exp) });
  }

  /* --- media: 有効会員のみ / Range対応 --- */
  const mm = /^\/media\/(\d+)$/.exec(p);
  if (mm && req.method === 'GET') {
    let allowed = isActiveMember(user);
    if (!allowed) {
      const u = Number(url.searchParams.get('u'));
      const e = Number(url.searchParams.get('e'));
      const s = url.searchParams.get('s') || '';
      if (u && e && e > Date.now() && s === signMedia(u, Number(mm[1]), e)) {
        const tokenUser = db.prepare('SELECT * FROM users WHERE id = ?').get(u);
        allowed = isActiveMember(tokenUser);
      }
    }
    if (!allowed) return sendJSON(res, 403, { error: 'フル再生は会員限定です' });
    const track = db.prepare('SELECT * FROM tracks WHERE id = ?').get(Number(mm[1]));
    if (!track) return sendJSON(res, 404, { error: 'not found' });
    return serveFileWithRange(req, res, path.join(UPLOAD_DIR, track.file_name), track.mime);
  }
  const cv = /^\/covers\/(\d+)$/.exec(p);
  if (cv && req.method === 'GET') {
    const track = db.prepare('SELECT * FROM tracks WHERE id = ?').get(Number(cv[1]));
    if (!track || !track.cover_name) { res.writeHead(404); return res.end(); }
    return serveFileWithRange(req, res, path.join(UPLOAD_DIR, track.cover_name), track.cover_mime);
  }

  /* --- upload: YOKOSQUAD(オーナー)のみ --- */
  if (p === '/api/upload' && req.method === 'POST') {
    if (!user || user.role !== 'owner') return sendJSON(res, 403, { error: '曲・動画をアップロードできるのはYOKOSQUAD（オーナー）だけです' });
    const saved = {};
    const result = await parseMultipart(req, {
      onFile(name, filename, contentType) {
        const mime = resolveMime(filename, contentType);
        const isVideo = mime.startsWith('video/');
        const isCover = name === 'cover';
        const maxBytes = isCover ? COVER_MAX : isVideo ? VIDEO_MAX : AUDIO_MAX;
        const stored = crypto.randomBytes(12).toString('hex') + path.extname(filename || '').toLowerCase();
        const filePath = path.join(UPLOAD_DIR, stored);
        saved[name] = { stored, mime, isVideo };
        return { stream: fs.createWriteStream(filePath), path: filePath, maxBytes };
      },
    });
    const media = result.files.media;
    if (!media) return sendJSON(res, 400, { error: 'メディアファイルが必要です' });
    if (media.tooBig) {
      try { fs.unlinkSync(media.path); } catch {}
      return sendJSON(res, 400, { error: 'ファイルサイズが上限を超えています（音声12MB / 動画2GB）' });
    }
    const mediaMime = saved.media.mime;
    const mediaType = mediaMime.startsWith('video/') ? 'video' : 'audio';
    let coverName = null, coverMime = null, coverAnimated = 0;
    if (result.files.cover && !result.files.cover.tooBig) {
      coverName = saved.cover.stored;
      coverMime = saved.cover.mime;
      coverAnimated = detectAnimated(fs.readFileSync(result.files.cover.path)) ? 1 : 0;
    }
    const info = db.prepare(
      'INSERT INTO tracks (title, genre, note, media_type, file_name, mime, cover_name, cover_mime, cover_animated, published, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)'
    ).run(result.fields.title || 'Untitled', result.fields.genre || '', result.fields.note || '',
      mediaType, saved.media.stored, mediaMime, coverName, coverMime, coverAnimated,
      result.fields.published === '0' ? 0 : 1, Date.now());
    return sendJSON(res, 200, { ok: true, id: Number(info.lastInsertRowid) });
  }

  /* --- track edit/delete: YOKOSQUADのみ --- */
  const tm = /^\/api\/tracks\/(\d+)$/.exec(p);
  if (tm && (req.method === 'PATCH' || req.method === 'DELETE')) {
    if (!user || user.role !== 'owner') return sendJSON(res, 403, { error: '編集できるのはYOKOSQUADだけです' });
    const track = db.prepare('SELECT * FROM tracks WHERE id = ?').get(Number(tm[1]));
    if (!track) return sendJSON(res, 404, { error: 'not found' });
    if (req.method === 'DELETE') {
      for (const f of [track.file_name, track.cover_name]) {
        if (f) { try { fs.unlinkSync(path.join(UPLOAD_DIR, f)); } catch {} }
      }
      db.prepare('DELETE FROM tracks WHERE id = ?').run(track.id);
      db.prepare('DELETE FROM likes WHERE track_id = ?').run(track.id);
      db.prepare('DELETE FROM comments WHERE track_id = ?').run(track.id);
      db.prepare('DELETE FROM playlist_items WHERE track_id = ?').run(track.id);
      return sendJSON(res, 200, { ok: true });
    }
    // PATCH は multipart (ジャケ写差し替え可) / JSON の両対応
    if ((req.headers['content-type'] || '').includes('multipart/form-data')) {
      const saved = {};
      const result = await parseMultipart(req, {
        onFile(name, filename, contentType) {
          const stored = crypto.randomBytes(12).toString('hex') + path.extname(filename || '').toLowerCase();
          const filePath = path.join(UPLOAD_DIR, stored);
          saved[name] = { stored, mime: resolveMime(filename, contentType) };
          return { stream: fs.createWriteStream(filePath), path: filePath, maxBytes: COVER_MAX };
        },
      });
      const f = result.fields;
      if (result.files.cover && !result.files.cover.tooBig) {
        if (track.cover_name) { try { fs.unlinkSync(path.join(UPLOAD_DIR, track.cover_name)); } catch {} }
        db.prepare('UPDATE tracks SET cover_name = ?, cover_mime = ?, cover_animated = ? WHERE id = ?')
          .run(saved.cover.stored, saved.cover.mime, detectAnimated(fs.readFileSync(result.files.cover.path)) ? 1 : 0, track.id);
      }
      if (f.removeCover === '1') {
        if (track.cover_name) { try { fs.unlinkSync(path.join(UPLOAD_DIR, track.cover_name)); } catch {} }
        db.prepare('UPDATE tracks SET cover_name = NULL, cover_mime = NULL, cover_animated = 0 WHERE id = ?').run(track.id);
      }
      db.prepare('UPDATE tracks SET title = ?, genre = ?, note = ?, published = ? WHERE id = ?')
        .run(f.title ?? track.title, f.genre ?? track.genre, f.note ?? track.note,
          f.published !== undefined ? (f.published === '1' ? 1 : 0) : track.published, track.id);
    } else {
      const b = await readJSON(req);
      db.prepare('UPDATE tracks SET title = ?, genre = ?, note = ?, published = ? WHERE id = ?')
        .run(b.title ?? track.title, b.genre ?? track.genre, b.note ?? track.note,
          b.published !== undefined ? (b.published ? 1 : 0) : track.published, track.id);
    }
    return sendJSON(res, 200, { ok: true });
  }

  /* --- payments (会員側) --- */
  if (p === '/api/my/payments' && req.method === 'GET') {
    if (!user) return sendJSON(res, 401, { error: 'ログインが必要です' });
    const rows = db.prepare('SELECT * FROM payments WHERE user_id = ? ORDER BY created_at DESC').all(user.id);
    return sendJSON(res, 200, { payments: rows, paidUntil: Number(user.paid_until), active: isActiveMember(user) });
  }
  if (p === '/api/my/payments/report' && req.method === 'POST') {
    if (!user) return sendJSON(res, 401, { error: 'ログインが必要です' });
    let pay = db.prepare("SELECT * FROM payments WHERE user_id = ? AND status IN ('pending','reported') ORDER BY created_at ASC").get(user.id);
    if (!pay) {
      const info = db.prepare('INSERT INTO payments (user_id, amount, label, status, created_at) VALUES (?,?,?, ?,?)')
        .run(user.id, MONTHLY_FEE, '月額分', 'pending', Date.now());
      pay = db.prepare('SELECT * FROM payments WHERE id = ?').get(Number(info.lastInsertRowid));
    }
    db.prepare("UPDATE payments SET status = 'reported', reported_at = ? WHERE id = ?").run(Date.now(), pay.id);
    return sendJSON(res, 200, { ok: true });
  }

  /* --- admin --- */
  if (p.startsWith('/api/admin/')) {
    if (!user || user.role !== 'owner') return sendJSON(res, 403, { error: 'YOKOSQUADだけです' });
    if (p === '/api/admin/payments' && req.method === 'GET') {
      const rows = db.prepare(
        `SELECT pay.*, u.name AS user_name, u.email AS user_email FROM payments pay
         JOIN users u ON u.id = pay.user_id ORDER BY pay.created_at DESC`).all();
      return sendJSON(res, 200, { payments: rows });
    }
    const pc = /^\/api\/admin\/payments\/(\d+)\/confirm$/.exec(p);
    if (pc && req.method === 'POST') {
      const pay = db.prepare('SELECT * FROM payments WHERE id = ?').get(Number(pc[1]));
      if (!pay) return sendJSON(res, 404, { error: 'not found' });
      const member = db.prepare('SELECT * FROM users WHERE id = ?').get(pay.user_id);
      const base = Math.max(Date.now(), Number(member.paid_until) || 0);
      const until = base + 30 * 24 * 60 * 60 * 1000;
      db.prepare('UPDATE users SET paid_until = ? WHERE id = ?').run(until, member.id);
      db.prepare("UPDATE payments SET status = 'paid', confirmed_at = ? WHERE id = ?").run(Date.now(), pay.id);
      return sendJSON(res, 200, { ok: true, paidUntil: until });
    }
    if (p === '/api/admin/stats' && req.method === 'GET') {
      const DAY = 24 * 60 * 60 * 1000;
      const jstKey = (ts) => new Date(ts + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
      const todayKey = jstKey(Date.now());
      const todayStartUtc = Date.parse(todayKey + 'T00:00:00Z') - 9 * 60 * 60 * 1000;
      const range = url.searchParams.get('range') || '14';
      const tracks = db.prepare('SELECT id, title, media_type FROM tracks ORDER BY created_at DESC').all();
      const totals = db.prepare('SELECT track_id, COUNT(*) AS c FROM plays GROUP BY track_id').all();
      const totalMap = new Map(totals.map((r) => [r.track_id, r.c]));
      let keys; let granularity; let rows; let bucket;
      if (range === 'all') {
        granularity = 'month';
        const first = db.prepare('SELECT MIN(played_at) AS m FROM plays').get();
        const startKey = first && first.m ? jstKey(first.m).slice(0, 7) : todayKey.slice(0, 7);
        keys = [];
        let [y, m] = startKey.split('-').map(Number);
        const [ey, em] = todayKey.slice(0, 7).split('-').map(Number);
        while (y < ey || (y === ey && m <= em)) {
          keys.push(y + '-' + String(m).padStart(2, '0'));
          m++; if (m > 12) { m = 1; y++; }
        }
        if (keys.length > 60) keys = keys.slice(keys.length - 60);
        rows = db.prepare('SELECT track_id, played_at FROM plays').all();
        bucket = (ts) => jstKey(ts).slice(0, 7);
      } else {
        granularity = 'day';
        const n = [14, 30, 90].includes(Number(range)) ? Number(range) : 14;
        keys = [];
        for (let i = n - 1; i >= 0; i--) keys.push(jstKey(todayStartUtc - i * DAY));
        rows = db.prepare('SELECT track_id, played_at FROM plays WHERE played_at >= ?').all(todayStartUtc - (n - 1) * DAY);
        bucket = (ts) => jstKey(ts);
      }
      const keySet = new Set(keys);
      const dayMap = new Map();
      for (const r of rows) {
        const b = bucket(r.played_at);
        if (!keySet.has(b)) continue;
        const k = r.track_id + '|' + b;
        dayMap.set(k, (dayMap.get(k) || 0) + 1);
      }
      const stats = tracks.map((t) => ({
        trackId: t.id, title: t.title, mediaType: t.media_type,
        total: totalMap.get(t.id) || 0,
        days: keys.map((d) => dayMap.get(t.id + '|' + d) || 0),
      }));
      return sendJSON(res, 200, { days: keys, granularity, range, stats });
    }
    if (p === '/api/admin/members' && req.method === 'GET') {
      const rows = db.prepare("SELECT id, name, email, role, status, paid_until, created_at FROM users ORDER BY created_at ASC").all();
      return sendJSON(res, 200, { members: rows });
    }
    const ms = /^\/api\/admin\/members\/(\d+)\/(suspend|resume|remove)$/.exec(p);
    if (ms && req.method === 'POST') {
      const target = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(ms[1]));
      if (!target || target.role === 'owner') return sendJSON(res, 400, { error: '対象が無効です' });
      if (ms[2] === 'suspend') db.prepare("UPDATE users SET status = 'suspended' WHERE id = ?").run(target.id);
      if (ms[2] === 'resume') db.prepare("UPDATE users SET status = 'active' WHERE id = ?").run(target.id);
      if (ms[2] === 'remove') {
        db.prepare('DELETE FROM users WHERE id = ?').run(target.id);
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id);
        db.prepare('DELETE FROM likes WHERE user_id = ?').run(target.id);
        db.prepare('DELETE FROM comments WHERE user_id = ?').run(target.id);
        db.prepare('DELETE FROM payments WHERE user_id = ?').run(target.id);
        db.prepare('DELETE FROM playlists WHERE user_id = ?').run(target.id);
      }
      return sendJSON(res, 200, { ok: true });
    }
    if (p === '/api/admin/invites' && req.method === 'GET') {
      return sendJSON(res, 200, { invites: db.prepare('SELECT * FROM invites ORDER BY created_at DESC').all() });
    }
    if (p === '/api/admin/invites' && req.method === 'POST') {
      const code = 'YSQ-' + crypto.randomBytes(4).toString('hex').toUpperCase();
      db.prepare('INSERT INTO invites (code, created_by, created_at) VALUES (?,?,?)').run(code, user.id, Date.now());
      return sendJSON(res, 200, { ok: true, code });
    }
    const iv = /^\/api\/admin\/invites\/(.+)\/revoke$/.exec(p);
    if (iv && req.method === 'POST') {
      db.prepare('UPDATE invites SET revoked = 1 WHERE code = ?').run(decodeURIComponent(iv[1]));
      return sendJSON(res, 200, { ok: true });
    }
  }

  /* --- playlists (本人のみ) --- */
  if (p === '/api/playlists' && req.method === 'GET') {
    if (!user) return sendJSON(res, 401, { error: 'ログインが必要です' });
    const rows = db.prepare('SELECT * FROM playlists WHERE user_id = ? ORDER BY created_at ASC').all(user.id);
    const out = rows.map((pl) => {
      const items = db.prepare(
        'SELECT t.* FROM playlist_items pi JOIN tracks t ON t.id = pi.track_id WHERE pi.playlist_id = ? ORDER BY pi.position ASC'
      ).all(pl.id);
      return { id: pl.id, name: pl.name, tracks: items.map((t) => publicTrack(t, user)) };
    });
    return sendJSON(res, 200, { playlists: out });
  }
  if (p === '/api/playlists' && req.method === 'POST') {
    if (!user) return sendJSON(res, 401, { error: 'ログインが必要です' });
    const { name } = await readJSON(req);
    if (!name) return sendJSON(res, 400, { error: '名前が必要です' });
    const info = db.prepare('INSERT INTO playlists (user_id, name, created_at) VALUES (?,?,?)').run(user.id, name, Date.now());
    return sendJSON(res, 200, { ok: true, id: Number(info.lastInsertRowid) });
  }
  const plm = /^\/api\/playlists\/(\d+)(\/items)?$/.exec(p);
  if (plm) {
    if (!user) return sendJSON(res, 401, { error: 'ログインが必要です' });
    const pl = db.prepare('SELECT * FROM playlists WHERE id = ? AND user_id = ?').get(Number(plm[1]), user.id);
    if (!pl) return sendJSON(res, 404, { error: 'not found' });
    if (req.method === 'PATCH' && !plm[2]) {
      const { name } = await readJSON(req);
      db.prepare('UPDATE playlists SET name = ? WHERE id = ?').run(name || pl.name, pl.id);
      return sendJSON(res, 200, { ok: true });
    }
    if (req.method === 'DELETE' && !plm[2]) {
      db.prepare('DELETE FROM playlists WHERE id = ?').run(pl.id);
      db.prepare('DELETE FROM playlist_items WHERE playlist_id = ?').run(pl.id);
      return sendJSON(res, 200, { ok: true });
    }
    if (req.method === 'POST' && plm[2]) {
      const { trackId } = await readJSON(req);
      const maxPos = db.prepare('SELECT COALESCE(MAX(position), -1) m FROM playlist_items WHERE playlist_id = ?').get(pl.id).m;
      db.prepare('INSERT OR IGNORE INTO playlist_items (playlist_id, track_id, position) VALUES (?,?,?)')
        .run(pl.id, Number(trackId), maxPos + 1);
      return sendJSON(res, 200, { ok: true });
    }
    if (req.method === 'DELETE' && plm[2]) {
      const { trackId } = await readJSON(req);
      db.prepare('DELETE FROM playlist_items WHERE playlist_id = ? AND track_id = ?').run(pl.id, Number(trackId));
      return sendJSON(res, 200, { ok: true });
    }
  }

  return sendJSON(res, 404, { error: 'not found' });
}

/* ---------------- static + server ---------------- */
const STATIC_MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.jpg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/media/') || url.pathname.startsWith('/covers/')) {
      return await handleApi(req, res, url);
    }
    let file = url.pathname === '/' ? '/index.html' : url.pathname;
    const filePath = path.join(PUBLIC_DIR, path.normalize(file).replace(/^([/\\])+/, ''));
    if (!filePath.startsWith(PUBLIC_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404); return res.end('not found');
    }
    const stat = fs.statSync(filePath);
    const etag = '"' + stat.size + '-' + Math.floor(stat.mtimeMs) + '"';
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache' });
      return res.end();
    }
    res.writeHead(200, {
      'Content-Type': STATIC_MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      ETag: etag, 'Cache-Control': 'no-cache',
    });
    fs.createReadStream(filePath).pipe(res);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) sendJSON(res, 500, { error: 'server error' });
  }
});
server.listen(PORT, () => console.log(`YOKOSQUAD site listening on http://localhost:${PORT}`));

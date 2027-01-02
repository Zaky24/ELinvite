/**
 * ELInvite Cloudflare Worker
 * - Serves static assets via Workers Static Assets (env.ASSETS)
 * - Maintenance Mode middleware (like `php artisan down`) with secret ?bypass=... cookie
 * - Public API: /api/config, /api/guest, /api/wishes (with Cloudflare Turnstile siteverify)
 * - R2 media streaming (/media/*) with HTTP Range support for audio & WebP images
 * - Protected Admin CMS API (/api/admin/*) with HMAC-SHA256 signed HttpOnly cookie middleware:
 *   - Config CRUD, Guests CRUD + Bulk Excel/CSV import, Wishes moderation (pin/hide/delete),
 *     WebP photo upload, and Audio (.mp3/.m4a/.ogg/.wav) upload
 */

const SESSION_COOKIE_NAME = 'elinvite_admin_session';
const BYPASS_COOKIE_NAME = 'elinvite_maintenance_bypass';
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days
const MAX_WEBP_BYTES = 2 * 1024 * 1024; // 2 MB (WebP is typically < 250 KB)
const MAX_AUDIO_BYTES = 6 * 1024 * 1024; // 6 MB (plenty for 3-5 min MP3 on D1 Free Tier)
const D1_CHUNK_BYTES = 256 * 1024; // 256 KB raw (~340 KB base64, safely under D1 row limit)

let schemaReady = false;

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

function logEvent(level, event, details = {}) {
  console.log(
    JSON.stringify({
      level,
      event,
      timestamp: new Date().toISOString(),
      ...details,
    })
  );
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function ensureSchema(db) {
  if (schemaReady || !db) return;
  await db.batch([
    db.prepare(`
      CREATE TABLE IF NOT EXISTS site_config (
        key TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS wishes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        guests TEXT NOT NULL DEFAULT '1 Orang',
        status TEXT NOT NULL DEFAULT 'Hadir',
        message TEXT NOT NULL,
        is_pinned INTEGER NOT NULL DEFAULT 0,
        is_hidden INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      )
    `),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_wishes_created_at ON wishes (created_at DESC)`),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS guests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        code TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        phone TEXT NOT NULL DEFAULT '',
        group_name TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      )
    `),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_guests_code ON guests (code)`),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS media_files (
        key TEXT PRIMARY KEY,
        content_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        total_chunks INTEGER NOT NULL,
        created_at TEXT NOT NULL
      )
    `),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS media_chunks (
        media_key TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        data_b64 TEXT NOT NULL,
        PRIMARY KEY (media_key, chunk_index)
      )
    `),
  ]);

  // Safe migration for existing databases created with 0001_init.sql
  try {
    await db.prepare('ALTER TABLE wishes ADD COLUMN is_pinned INTEGER NOT NULL DEFAULT 0').run();
  } catch {}
  try {
    await db.prepare('ALTER TABLE wishes ADD COLUMN is_hidden INTEGER NOT NULL DEFAULT 0').run();
  } catch {}

  schemaReady = true;
}

async function getStoredConfig(db) {
  if (!db) return { config: null, updatedAt: null };
  await ensureSchema(db);
  const row = await db
    .prepare('SELECT data, updated_at FROM site_config WHERE key = ?')
    .bind('main')
    .first();
  if (!row) return { config: null, updatedAt: null };
  try {
    return { config: JSON.parse(row.data), updatedAt: row.updated_at };
  } catch {
    return { config: null, updatedAt: null };
  }
}

function sanitizePublicConfig(config) {
  if (!config || typeof config !== 'object') return config;
  const clone = structuredClone(config);
  if (clone.maintenance && typeof clone.maintenance === 'object') {
    delete clone.maintenance.bypassKey;
  }
  return clone;
}

/* ============================================================================
   CRYPTO, COOKIES & AUTH MIDDLEWARE
   ============================================================================ */

async function sha256Bytes(text) {
  const data = new TextEncoder().encode(text);
  const hash = await crypto.subtle.digest('SHA-256', data);
  return new Uint8Array(hash);
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

async function timingSafeStringEqual(a, b) {
  const [ha, hb] = await Promise.all([sha256Bytes(String(a)), sha256Bytes(String(b))]);
  return timingSafeEqual(ha, hb);
}

function toBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function getSigningKey(secret, purpose) {
  const rawKey = await sha256Bytes(`elinvite-${purpose}:${secret}`);
  return crypto.subtle.importKey('raw', rawKey, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}

async function createSignedToken(secret, purpose, ttlSeconds = SESSION_TTL_SECONDS) {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const nonceBytes = new Uint8Array(12);
  crypto.getRandomValues(nonceBytes);
  const payload = `${exp}.${toBase64Url(nonceBytes)}`;
  const key = await getSigningKey(secret, purpose);
  const sigBuffer = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload));
  return `${payload}.${toBase64Url(new Uint8Array(sigBuffer))}`;
}

async function verifySignedToken(token, secret, purpose) {
  if (!token || !secret) return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;

  const [expStr, nonce, providedSig] = parts;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) {
    return false;
  }

  const payload = `${expStr}.${nonce}`;
  const key = await getSigningKey(secret, purpose);
  const expectedSigBuf = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload));
  const expectedSig = toBase64Url(new Uint8Array(expectedSigBuf));

  return timingSafeEqual(
    new TextEncoder().encode(providedSig),
    new TextEncoder().encode(expectedSig)
  );
}

function getCookie(request, name) {
  const cookieHeader = request.headers.get('Cookie');
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return null;
}

function buildCookie(name, value, requestUrl, maxAge, sameSite = 'Strict') {
  const isHttps = new URL(requestUrl).protocol === 'https:';
  const attrs = [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    `SameSite=${sameSite}`,
    `Max-Age=${maxAge}`,
  ];
  if (isHttps) attrs.push('Secure');
  return attrs.join('; ');
}

function getAdminSecret(env) {
  return env.ADMIN_PASSWORD || '';
}

async function isAuthenticated(request, env) {
  const secret = getAdminSecret(env);
  if (!secret) return false;
  const token = getCookie(request, SESSION_COOKIE_NAME);
  return verifySignedToken(token, secret, 'session');
}

/* ============================================================================
   MAINTENANCE MODE RENDERER
   ============================================================================ */

function renderMaintenancePage(maintenance = {}) {
  const title = escapeHtml(maintenance.title || 'Undangan Sedang Dipersiapkan');
  const message = escapeHtml(
    maintenance.message ||
      'Kami sedang melakukan pembaruan konten undangan pernikahan. Silakan kunjungi kembali beberapa saat lagi.'
  );

  const html = `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="robots" content="noindex, nofollow">
  <title>${title} — ELInvite</title>
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Marcellus&family=Jost:wght@400;500&display=swap">
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
      padding: 1.5rem; background: #FAF8F5; color: #2E2A27; font-family: 'Jost', system-ui, sans-serif;
      background-image: radial-gradient(#D8C5A8 0.5px, transparent 0.5px); background-size: 24px 24px;
    }
    .card {
      max-width: 28rem; width: 100%; background: #FFFFFF; border: 1px solid #D8C5A8;
      border-radius: 1.25rem; padding: 2.5rem 2rem; text-align: center;
      box-shadow: 0 20px 50px -12px rgba(26,24,22,0.12);
    }
    .badge {
      display: inline-block; padding: 0.3rem 0.9rem; border-radius: 9999px;
      background: #F5F1EB; border: 1px solid #D8C5A8; color: #7D5F38;
      font-size: 0.72rem; letter-spacing: 0.12em; text-transform: uppercase; margin-bottom: 1.25rem;
    }
    h1 { font-family: 'Marcellus', Georgia, serif; font-size: 1.8rem; font-weight: 400; color: #1A1816; margin: 0 0 0.75rem; }
    p { font-size: 0.95rem; line-height: 1.65; color: #665F58; margin: 0; }
    .rule { height: 1px; width: 55%; margin: 1.5rem auto; background: linear-gradient(90deg, transparent, #D8C5A8, transparent); }
    .foot { font-size: 0.75rem; color: #9E7D53; }
  </style>
</head>
<body>
  <main class="card">
    <span class="badge">Mode Pemeliharaan</span>
    <h1>${title}</h1>
    <p>${message}</p>
    <div class="rule"></div>
    <p class="foot">ELInvite • Digital Wedding Invitation</p>
  </main>
</body>
</html>`;

  return new Response(html, {
    status: 503,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Retry-After': '3600',
    },
  });
}

/* ============================================================================
   CLOUDFLARE TURNSTILE SITEVERIFY (Canonical Server-Side Verification)
   ============================================================================ */

async function verifyTurnstileToken({ token, secret, remoteIp, expectedHostname, expectedAction = 'rsvp' }) {
  if (typeof token !== 'string' || token.length === 0 || token.length > 2048) {
    return { ok: false, reason: 'Token verifikasi tidak valid.' };
  }

  let result;
  try {
    const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      signal: AbortSignal.timeout(10_000),
      body: new URLSearchParams({
        secret,
        response: token,
        ...(remoteIp ? { remoteip: remoteIp } : {}),
      }),
    });
    if (!r.ok) throw new Error(`siteverify HTTP ${r.status}`);
    result = await r.json();
  } catch (err) {
    logEvent('error', 'turnstile_siteverify_error', { message: err?.message || String(err) });
    return { ok: false, reason: 'Gagal memverifikasi anti-spam. Silakan coba lagi.' };
  }

  if (!result.success) {
    return { ok: false, reason: 'Verifikasi "Saya bukan robot" gagal. Silakan ulangi.' };
  }
  if (expectedAction && result.action && result.action !== expectedAction) {
    return { ok: false, reason: 'Aksi verifikasi tidak sesuai.' };
  }
  if (expectedHostname && result.hostname && result.hostname !== expectedHostname) {
    return { ok: false, reason: 'Hostname verifikasi tidak cocok.' };
  }

  return { ok: true };
}

/* ============================================================================
   HELPERS: GUEST CODE GENERATOR & MEDIA VALIDATION
   ============================================================================ */

function generateGuestCode(prefix = 'RV') {
  const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  const bytes = new Uint8Array(5);
  crypto.getRandomValues(bytes);
  let suffix = '';
  for (let i = 0; i < bytes.length; i++) {
    suffix += alphabet[bytes[i] % alphabet.length];
  }
  return `${prefix}-${suffix}`;
}

function normalizeGuestCode(raw) {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '')
    .slice(0, 32);
}

function isValidWebP(bytes) {
  if (bytes.length < 12) return false;
  return (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  );
}

const ALLOWED_AUDIO_TYPES = {
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/ogg': 'ogg',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
};

function detectAudioFormat(file) {
  const mime = String(file.type || '').toLowerCase();
  if (ALLOWED_AUDIO_TYPES[mime]) {
    return { ext: ALLOWED_AUDIO_TYPES[mime], contentType: mime === 'audio/mp3' ? 'audio/mpeg' : mime };
  }
  const name = String(file.name || '').toLowerCase();
  if (name.endsWith('.mp3')) return { ext: 'mp3', contentType: 'audio/mpeg' };
  if (name.endsWith('.m4a')) return { ext: 'm4a', contentType: 'audio/mp4' };
  if (name.endsWith('.ogg')) return { ext: 'ogg', contentType: 'audio/ogg' };
  if (name.endsWith('.wav')) return { ext: 'wav', contentType: 'audio/wav' };
  return null;
}

/* ============================================================================
   D1 MEDIA STORAGE HELPERS (100% Free Tier — No R2 / Credit Card Needed)
   ============================================================================ */

function bytesToBase64(bytes) {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToBytes(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function putMediaToD1(db, key, arrayBuffer, contentType) {
  await ensureSchema(db);
  const bytes = new Uint8Array(arrayBuffer);
  const totalChunks = Math.max(1, Math.ceil(bytes.length / D1_CHUNK_BYTES));
  const now = new Date().toISOString();

  const statements = [
    db.prepare('DELETE FROM media_chunks WHERE media_key = ?').bind(key),
    db
      .prepare(
        `INSERT INTO media_files (key, content_type, size, total_chunks, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           content_type = excluded.content_type,
           size = excluded.size,
           total_chunks = excluded.total_chunks,
           created_at = excluded.created_at`
      )
      .bind(key, contentType, bytes.length, totalChunks, now),
  ];

  for (let i = 0; i < totalChunks; i++) {
    const slice = bytes.subarray(i * D1_CHUNK_BYTES, (i + 1) * D1_CHUNK_BYTES);
    statements.push(
      db
        .prepare('INSERT INTO media_chunks (media_key, chunk_index, data_b64) VALUES (?, ?, ?)')
        .bind(key, i, bytesToBase64(slice))
    );
  }

  await db.batch(statements);
}

async function getMediaFromD1(db, key) {
  await ensureSchema(db);
  const meta = await db
    .prepare('SELECT key, content_type, size, total_chunks FROM media_files WHERE key = ?')
    .bind(key)
    .first();
  if (!meta) return null;

  const { results } = await db
    .prepare('SELECT chunk_index, data_b64 FROM media_chunks WHERE media_key = ? ORDER BY chunk_index ASC')
    .bind(key)
    .all();

  const chunks = (results || []).map((r) => base64ToBytes(r.data_b64));
  const totalLen = chunks.reduce((sum, c) => sum + c.length, 0);
  const combined = new Uint8Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    combined.set(c, offset);
    offset += c.length;
  }

  return {
    bytes: combined,
    contentType: meta.content_type,
    size: combined.length,
  };
}

async function deleteMediaFromD1(db, key) {
  await ensureSchema(db);
  await db.batch([
    db.prepare('DELETE FROM media_chunks WHERE media_key = ?').bind(key),
    db.prepare('DELETE FROM media_files WHERE key = ?').bind(key),
  ]);
}

/* ============================================================================
   MAIN FETCH HANDLER
   ============================================================================ */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method.toUpperCase();

    try {
      /* ----------------------------------------------------------------------
         0. MAINTENANCE MODE MIDDLEWARE (Public Root / index.html)
         ---------------------------------------------------------------------- */
      if ((pathname === '/' || pathname === '/index.html') && (method === 'GET' || method === 'HEAD')) {
        const { config } = await getStoredConfig(env.DB);
        const maintenance = config?.maintenance;

        if (maintenance?.enabled) {
          const bypassKey = String(maintenance.bypassKey || '').trim();
          const queryBypass = url.searchParams.get('bypass');

          // If visitor provides the valid secret ?bypass=KEY, set HttpOnly cookie and redirect cleanly
          if (bypassKey && queryBypass && (await timingSafeStringEqual(queryBypass, bypassKey))) {
            const bypassToken = await createSignedToken(bypassKey, 'maintenance-bypass', 60 * 60 * 24 * 3);
            const cleanUrl = new URL(request.url);
            cleanUrl.searchParams.delete('bypass');
            return new Response(null, {
              status: 302,
              headers: {
                Location: cleanUrl.pathname + cleanUrl.search,
                'Set-Cookie': buildCookie(BYPASS_COOKIE_NAME, bypassToken, request.url, 60 * 60 * 24 * 3, 'Lax'),
                'Cache-Control': 'no-store',
              },
            });
          }

          const hasAdminSession = await isAuthenticated(request, env);
          const bypassCookie = getCookie(request, BYPASS_COOKIE_NAME);
          const hasValidBypass = bypassKey
            ? await verifySignedToken(bypassCookie, bypassKey, 'maintenance-bypass')
            : false;

          if (!hasAdminSession && !hasValidBypass) {
            return renderMaintenancePage(maintenance);
          }
        }
      }

      /* ----------------------------------------------------------------------
         1. MEDIA DELIVERY: GET /media/<key> (R2 if bound, else D1 Free Tier)
         ---------------------------------------------------------------------- */
      if (pathname.startsWith('/media/')) {
        if (method !== 'GET' && method !== 'HEAD') {
          return new Response('Method Not Allowed', { status: 405 });
        }

        const key = decodeURIComponent(pathname.slice('/media/'.length));
        if (!key || key.includes('..')) {
          return new Response('Invalid media key', { status: 400 });
        }

        const rangeHeader = request.headers.get('Range');

        // Option A: R2 bucket if connected
        if (env.MEDIA) {
          const object = rangeHeader
            ? await env.MEDIA.get(key, { range: request.headers })
            : await env.MEDIA.get(key);
          if (!object) return new Response('Media not found', { status: 404 });

          const headers = new Headers();
          object.writeHttpMetadata(headers);
          headers.set('ETag', object.httpEtag);
          headers.set('Accept-Ranges', 'bytes');
          headers.set('Cache-Control', 'public, max-age=31536000, immutable');
          if (!headers.has('Content-Type')) {
            headers.set('Content-Type', key.endsWith('.mp3') ? 'audio/mpeg' : 'image/webp');
          }

          if (rangeHeader && object.range) {
            const offset = object.range.offset ?? 0;
            const length = object.range.length ?? object.size - offset;
            headers.set('Content-Range', `bytes ${offset}-${offset + length - 1}/${object.size}`);
            headers.set('Content-Length', String(length));
            return new Response(method === 'HEAD' ? null : object.body, { status: 206, headers });
          }

          headers.set('Content-Length', String(object.size));
          return new Response(method === 'HEAD' ? null : object.body, { headers });
        }

        // Option B: D1 Free Tier media storage
        if (!env.DB) {
          return jsonResponse({ error: 'Database D1 belum terhubung.' }, 503);
        }

        const media = await getMediaFromD1(env.DB, key);
        if (!media) {
          return new Response('Media not found', { status: 404 });
        }

        const headers = new Headers({
          'Content-Type': media.contentType || 'application/octet-stream',
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'public, max-age=31536000, immutable',
        });

        if (rangeHeader) {
          const match = rangeHeader.match(/bytes=(\d+)-(\d*)/);
          if (match) {
            const start = Number(match[1]);
            const end = match[2] ? Math.min(Number(match[2]), media.size - 1) : media.size - 1;
            if (start < media.size && start <= end) {
              const slice = media.bytes.subarray(start, end + 1);
              headers.set('Content-Range', `bytes ${start}-${end}/${media.size}`);
              headers.set('Content-Length', String(slice.length));
              return new Response(method === 'HEAD' ? null : slice, { status: 206, headers });
            }
          }
        }

        headers.set('Content-Length', String(media.size));
        return new Response(method === 'HEAD' ? null : media.bytes, { headers });
      }

      /* ----------------------------------------------------------------------
         2. PUBLIC API
         ---------------------------------------------------------------------- */
      if (pathname === '/api/config' && method === 'GET') {
        if (!env.DB) {
          return jsonResponse({ config: null, source: 'fallback', turnstileReady: false });
        }
        const { config, updatedAt } = await getStoredConfig(env.DB);
        return jsonResponse({
          config: sanitizePublicConfig(config),
          updatedAt,
          source: config ? 'd1' : 'default',
          turnstileReady: Boolean(env.TURNSTILE_SECRET_KEY),
        });
      }

      // GET /api/guest?code=RV-XXXX — Verify unique guest invitation code
      if (pathname === '/api/guest' && method === 'GET') {
        const code = normalizeGuestCode(url.searchParams.get('code'));
        if (!code || !env.DB) {
          return jsonResponse({ valid: false });
        }
        await ensureSchema(env.DB);
        const guest = await env.DB.prepare(
          'SELECT code, name, group_name FROM guests WHERE UPPER(code) = UPPER(?)'
        )
          .bind(code)
          .first();

        if (!guest) {
          return jsonResponse({ valid: false });
        }
        return jsonResponse({ valid: true, guest });
      }

      // GET /api/wishes — Public visible wishes (pinned first, then newest)
      if (pathname === '/api/wishes' && method === 'GET') {
        if (!env.DB) {
          return jsonResponse({ wishes: [], source: 'fallback' });
        }
        await ensureSchema(env.DB);
        const { results } = await env.DB.prepare(
          'SELECT id, name, guests, status, message, is_pinned, created_at FROM wishes WHERE is_hidden = 0 ORDER BY is_pinned DESC, id DESC LIMIT 200'
        ).all();

        return jsonResponse({ wishes: results || [], source: 'd1' });
      }

      // POST /api/wishes — Submit RSVP & wish (with optional Invite-Only & Turnstile check)
      if (pathname === '/api/wishes' && method === 'POST') {
        if (!env.DB) {
          return jsonResponse({ error: 'Database D1 belum terhubung.' }, 503);
        }
        await ensureSchema(env.DB);

        let body;
        try {
          body = await request.json();
        } catch {
          return jsonResponse({ error: 'Payload JSON tidak valid.' }, 400);
        }

        const { config } = await getStoredConfig(env.DB);

        // Enforce invite-only code if enabled
        if (config?.security?.inviteOnly) {
          const guestCode = normalizeGuestCode(body.guestCode);
          if (!guestCode) {
            return jsonResponse({ error: 'Undangan bersifat privat. Gunakan tautan berkode unik.' }, 403);
          }
          const guestRow = await env.DB.prepare(
            'SELECT id FROM guests WHERE UPPER(code) = UPPER(?)'
          )
            .bind(guestCode)
            .first();
          if (!guestRow) {
            return jsonResponse({ error: 'Kode undangan tidak terdaftar.' }, 403);
          }
        }

        // Enforce Cloudflare Turnstile anti-spam if enabled & configured
        if (config?.security?.turnstileEnabled && env.TURNSTILE_SECRET_KEY) {
          const check = await verifyTurnstileToken({
            token: body.turnstileToken,
            secret: env.TURNSTILE_SECRET_KEY,
            remoteIp: request.headers.get('CF-Connecting-IP'),
            expectedHostname: url.hostname,
            expectedAction: 'rsvp',
          });
          if (!check.ok) {
            return jsonResponse({ error: check.reason }, 403);
          }
        }

        const name = String(body.name || '').trim().slice(0, 80);
        const guests = String(body.guests || '1 Orang').trim().slice(0, 40);
        const statusRaw = String(body.status || 'Hadir').trim();
        const status = statusRaw === 'Berhalangan' ? 'Berhalangan' : 'Hadir';
        const message = String(body.message || '').trim().slice(0, 600);

        if (!name || !message) {
          return jsonResponse({ error: 'Nama dan ucapan wajib diisi.' }, 400);
        }

        const createdAt = new Date().toISOString();
        const insertResult = await env.DB.prepare(
          'INSERT INTO wishes (name, guests, status, message, is_pinned, is_hidden, created_at) VALUES (?, ?, ?, ?, 0, 0, ?)'
        )
          .bind(name, guests, status, message, createdAt)
          .run();

        const wish = {
          id: insertResult.meta?.last_row_id,
          name,
          guests,
          status,
          message,
          is_pinned: 0,
          created_at: createdAt,
        };

        logEvent('info', 'wish_created', { id: wish.id, status });
        return jsonResponse({ ok: true, wish }, 201);
      }

      /* ----------------------------------------------------------------------
         3. ADMIN AUTH ROUTES
         ---------------------------------------------------------------------- */
      if (pathname === '/api/admin/login' && method === 'POST') {
        const secret = getAdminSecret(env);
        if (!secret) {
          return jsonResponse(
            { error: 'ADMIN_PASSWORD belum diatur di Cloudflare Secrets.' },
            503
          );
        }

        let body;
        try {
          body = await request.json();
        } catch {
          return jsonResponse({ error: 'Payload JSON tidak valid.' }, 400);
        }

        const password = String(body.password || '');
        if (!(await timingSafeStringEqual(password, secret))) {
          logEvent('warn', 'admin_login_failed');
          return jsonResponse({ error: 'Password admin salah.' }, 401);
        }

        const token = await createSignedToken(secret, 'session', SESSION_TTL_SECONDS);
        logEvent('info', 'admin_login_success');
        return jsonResponse(
          { ok: true },
          200,
          { 'Set-Cookie': buildCookie(SESSION_COOKIE_NAME, token, request.url, SESSION_TTL_SECONDS) }
        );
      }

      if (pathname === '/api/admin/logout' && method === 'POST') {
        return jsonResponse(
          { ok: true },
          200,
          { 'Set-Cookie': buildCookie(SESSION_COOKIE_NAME, '', request.url, 0) }
        );
      }

      if (pathname === '/api/admin/me' && method === 'GET') {
        const secret = getAdminSecret(env);
        const authed = await isAuthenticated(request, env);
        const mediaBackend = env.MEDIA ? 'r2' : env.DB ? 'd1' : 'none';
        return jsonResponse({
          authenticated: authed,
          configured: Boolean(secret),
          bindings: {
            db: Boolean(env.DB),
            media: mediaBackend !== 'none',
            mediaBackend,
            turnstileSecret: Boolean(env.TURNSTILE_SECRET_KEY),
          },
        });
      }

      /* ----------------------------------------------------------------------
         4. PROTECTED ADMIN MIDDLEWARE (/api/admin/*)
         ---------------------------------------------------------------------- */
      if (pathname.startsWith('/api/admin/')) {
        const authed = await isAuthenticated(request, env);
        if (!authed) {
          return jsonResponse({ error: 'Unauthorized. Silakan login terlebih dahulu.' }, 401);
        }

        // GET /api/admin/config — Full config including maintenance.bypassKey
        if (pathname === '/api/admin/config' && method === 'GET') {
          if (!env.DB) return jsonResponse({ config: null });
          const { config, updatedAt } = await getStoredConfig(env.DB);
          return jsonResponse({ config, updatedAt });
        }

        // PUT /api/admin/config — Save CMS config
        if (pathname === '/api/admin/config' && method === 'PUT') {
          if (!env.DB) {
            return jsonResponse({ error: 'Database D1 belum terhubung.' }, 503);
          }
          await ensureSchema(env.DB);

          let body;
          try {
            body = await request.json();
          } catch {
            return jsonResponse({ error: 'Payload JSON tidak valid.' }, 400);
          }

          if (!body.config || typeof body.config !== 'object') {
            return jsonResponse({ error: 'Data config tidak valid.' }, 400);
          }

          const updatedAt = new Date().toISOString();
          await env.DB.prepare(
            `INSERT INTO site_config (key, data, updated_at)
             VALUES (?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`
          )
            .bind('main', JSON.stringify(body.config), updatedAt)
            .run();

          logEvent('info', 'admin_config_updated', { updatedAt });
          return jsonResponse({ ok: true, updatedAt });
        }

        // POST /api/admin/config/reset
        if (pathname === '/api/admin/config/reset' && method === 'POST') {
          if (!env.DB) return jsonResponse({ error: 'Database D1 belum terhubung.' }, 503);
          await ensureSchema(env.DB);
          await env.DB.prepare('DELETE FROM site_config WHERE key = ?').bind('main').run();
          logEvent('info', 'admin_config_reset');
          return jsonResponse({ ok: true });
        }

        /* ---- GUESTS CRUD & BULK IMPORT ---- */
        if (pathname === '/api/admin/guests' && method === 'GET') {
          if (!env.DB) return jsonResponse({ guests: [] });
          await ensureSchema(env.DB);
          const { results } = await env.DB.prepare(
            'SELECT id, code, name, phone, group_name, notes, created_at FROM guests ORDER BY id DESC'
          ).all();
          return jsonResponse({ guests: results || [] });
        }

        if (pathname === '/api/admin/guests' && method === 'POST') {
          if (!env.DB) return jsonResponse({ error: 'Database D1 belum terhubung.' }, 503);
          await ensureSchema(env.DB);

          let body;
          try {
            body = await request.json();
          } catch {
            return jsonResponse({ error: 'Payload JSON tidak valid.' }, 400);
          }

          const name = String(body.name || '').trim().slice(0, 100);
          if (!name) return jsonResponse({ error: 'Nama tamu wajib diisi.' }, 400);

          const phone = String(body.phone || '').trim().slice(0, 30);
          const groupName = String(body.group_name || '').trim().slice(0, 60);
          const notes = String(body.notes || '').trim().slice(0, 150);
          const code = normalizeGuestCode(body.code) || generateGuestCode('RV');
          const createdAt = new Date().toISOString();

          try {
            const res = await env.DB.prepare(
              'INSERT INTO guests (code, name, phone, group_name, notes, created_at) VALUES (?, ?, ?, ?, ?, ?)'
            )
              .bind(code, name, phone, groupName, notes, createdAt)
              .run();

            return jsonResponse(
              {
                ok: true,
                guest: {
                  id: res.meta?.last_row_id,
                  code,
                  name,
                  phone,
                  group_name: groupName,
                  notes,
                  created_at: createdAt,
                },
              },
              201
            );
          } catch {
            return jsonResponse({ error: 'Kode tamu sudah digunakan. Silakan coba lagi.' }, 409);
          }
        }

        if (pathname === '/api/admin/guests/import' && method === 'POST') {
          if (!env.DB) return jsonResponse({ error: 'Database D1 belum terhubung.' }, 503);
          await ensureSchema(env.DB);

          let body;
          try {
            body = await request.json();
          } catch {
            return jsonResponse({ error: 'Payload JSON tidak valid.' }, 400);
          }

          const rows = Array.isArray(body.guests) ? body.guests.slice(0, 500) : [];
          if (!rows.length) {
            return jsonResponse({ error: 'Tidak ada data tamu untuk diimpor.' }, 400);
          }

          const now = new Date().toISOString();
          const statements = [];
          const seenCodes = new Set();

          for (const item of rows) {
            const name = String(item?.name || '').trim().slice(0, 100);
            if (!name) continue;
            const phone = String(item?.phone || '').trim().slice(0, 30);
            const groupName = String(item?.group_name || '').trim().slice(0, 60);
            const notes = String(item?.notes || '').trim().slice(0, 150);

            let code = normalizeGuestCode(item?.code);
            if (!code || seenCodes.has(code)) {
              do {
                code = generateGuestCode('RV');
              } while (seenCodes.has(code));
            }
            seenCodes.add(code);

            statements.push(
              env.DB.prepare(
                'INSERT OR IGNORE INTO guests (code, name, phone, group_name, notes, created_at) VALUES (?, ?, ?, ?, ?, ?)'
              ).bind(code, name, phone, groupName, notes, now)
            );
          }

          if (!statements.length) {
            return jsonResponse({ error: 'Semua baris kosong atau tidak memiliki nama tamu.' }, 400);
          }

          await env.DB.batch(statements);
          logEvent('info', 'admin_guests_imported', { count: statements.length });
          return jsonResponse({ ok: true, imported: statements.length }, 201);
        }

        const guestMatch = pathname.match(/^\/api\/admin\/guests\/(\d+)$/);
        if (guestMatch && method === 'PUT') {
          if (!env.DB) return jsonResponse({ error: 'Database D1 belum terhubung.' }, 503);
          await ensureSchema(env.DB);
          const id = Number(guestMatch[1]);

          let body;
          try {
            body = await request.json();
          } catch {
            return jsonResponse({ error: 'Payload JSON tidak valid.' }, 400);
          }

          const name = String(body.name || '').trim().slice(0, 100);
          if (!name) return jsonResponse({ error: 'Nama tamu wajib diisi.' }, 400);
          const phone = String(body.phone || '').trim().slice(0, 30);
          const groupName = String(body.group_name || '').trim().slice(0, 60);
          const notes = String(body.notes || '').trim().slice(0, 150);

          await env.DB.prepare(
            'UPDATE guests SET name = ?, phone = ?, group_name = ?, notes = ? WHERE id = ?'
          )
            .bind(name, phone, groupName, notes, id)
            .run();

          return jsonResponse({ ok: true, id });
        }

        if (guestMatch && method === 'DELETE') {
          if (!env.DB) return jsonResponse({ error: 'Database D1 belum terhubung.' }, 503);
          await ensureSchema(env.DB);
          const id = Number(guestMatch[1]);
          await env.DB.prepare('DELETE FROM guests WHERE id = ?').bind(id).run();
          return jsonResponse({ ok: true, id });
        }

        /* ---- WISHES MODERATION (PIN / HIDE / DELETE) ---- */
        if (pathname === '/api/admin/wishes' && method === 'GET') {
          if (!env.DB) {
            return jsonResponse({ wishes: [], stats: { total: 0, hadir: 0, berhalangan: 0, hidden: 0 } });
          }
          await ensureSchema(env.DB);
          const { results } = await env.DB.prepare(
            'SELECT id, name, guests, status, message, is_pinned, is_hidden, created_at FROM wishes ORDER BY is_pinned DESC, id DESC'
          ).all();
          const wishes = results || [];
          const hadir = wishes.filter((w) => w.status === 'Hadir').length;
          const berhalangan = wishes.filter((w) => w.status === 'Berhalangan').length;
          const hidden = wishes.filter((w) => w.is_hidden).length;

          return jsonResponse({
            wishes,
            stats: { total: wishes.length, hadir, berhalangan, hidden },
          });
        }

        const wishMatch = pathname.match(/^\/api\/admin\/wishes\/(\d+)$/);
        if (wishMatch && method === 'PATCH') {
          if (!env.DB) return jsonResponse({ error: 'Database D1 belum terhubung.' }, 503);
          await ensureSchema(env.DB);
          const id = Number(wishMatch[1]);

          let body;
          try {
            body = await request.json();
          } catch {
            return jsonResponse({ error: 'Payload JSON tidak valid.' }, 400);
          }

          if (typeof body.is_pinned === 'boolean') {
            await env.DB.prepare('UPDATE wishes SET is_pinned = ? WHERE id = ?')
              .bind(body.is_pinned ? 1 : 0, id)
              .run();
          }
          if (typeof body.is_hidden === 'boolean') {
            await env.DB.prepare('UPDATE wishes SET is_hidden = ? WHERE id = ?')
              .bind(body.is_hidden ? 1 : 0, id)
              .run();
          }
          logEvent('info', 'admin_wish_moderated', { id, ...body });
          return jsonResponse({ ok: true, id });
        }

        if (wishMatch && method === 'DELETE') {
          if (!env.DB) return jsonResponse({ error: 'Database D1 belum terhubung.' }, 503);
          await ensureSchema(env.DB);
          const id = Number(wishMatch[1]);
          await env.DB.prepare('DELETE FROM wishes WHERE id = ?').bind(id).run();
          logEvent('info', 'admin_wish_deleted', { id });
          return jsonResponse({ ok: true, id });
        }

        /* ---- MEDIA UPLOADS (WEBP IMAGES + AUDIO -> R2 OR D1 FREE TIER) ---- */
        if (pathname === '/api/admin/upload' && method === 'POST') {
          if (!env.MEDIA && !env.DB) {
            return jsonResponse({ error: 'Penyimpanan D1/R2 belum terhubung di Cloudflare.' }, 503);
          }

          const formData = await request.formData();
          const file = formData.get('file');
          const folder =
            String(formData.get('folder') || 'uploads')
              .toLowerCase()
              .replace(/[^a-z0-9_-]/g, '') || 'uploads';

          if (!file || typeof file === 'string') {
            return jsonResponse({ error: 'File gambar tidak ditemukan.' }, 400);
          }
          if (file.size > MAX_WEBP_BYTES) {
            return jsonResponse({ error: 'Ukuran file WebP melebihi batas 2 MB.' }, 413);
          }

          const arrayBuffer = await file.arrayBuffer();
          if (!isValidWebP(new Uint8Array(arrayBuffer))) {
            return jsonResponse({ error: 'Format file harus WebP yang valid.' }, 400);
          }

          const key = `${folder}/${Date.now()}-${crypto.randomUUID().slice(0, 8)}.webp`;
          if (env.MEDIA) {
            await env.MEDIA.put(key, arrayBuffer, {
              httpMetadata: {
                contentType: 'image/webp',
                cacheControl: 'public, max-age=31536000, immutable',
              },
            });
          } else {
            await putMediaToD1(env.DB, key, arrayBuffer, 'image/webp');
          }

          logEvent('info', 'admin_media_uploaded', { key, size: file.size, backend: env.MEDIA ? 'r2' : 'd1' });
          return jsonResponse({ ok: true, key, url: `/media/${key}`, size: file.size }, 201);
        }

        if (pathname === '/api/admin/upload-audio' && method === 'POST') {
          if (!env.MEDIA && !env.DB) {
            return jsonResponse({ error: 'Penyimpanan D1/R2 belum terhubung di Cloudflare.' }, 503);
          }

          const formData = await request.formData();
          const file = formData.get('file');
          if (!file || typeof file === 'string') {
            return jsonResponse({ error: 'File audio tidak ditemukan.' }, 400);
          }
          if (file.size > MAX_AUDIO_BYTES) {
            return jsonResponse({ error: 'Ukuran audio melebihi batas 6 MB.' }, 413);
          }

          const format = detectAudioFormat(file);
          if (!format) {
            return jsonResponse(
              { error: 'Format audio tidak didukung. Gunakan MP3, M4A, OGG, atau WAV.' },
              400
            );
          }

          const key = `audio/${Date.now()}-${crypto.randomUUID().slice(0, 8)}.${format.ext}`;
          const arrayBuffer = await file.arrayBuffer();
          if (env.MEDIA) {
            await env.MEDIA.put(key, arrayBuffer, {
              httpMetadata: {
                contentType: format.contentType,
                cacheControl: 'public, max-age=31536000, immutable',
              },
            });
          } else {
            await putMediaToD1(env.DB, key, arrayBuffer, format.contentType);
          }

          logEvent('info', 'admin_audio_uploaded', { key, size: file.size, contentType: format.contentType, backend: env.MEDIA ? 'r2' : 'd1' });
          return jsonResponse(
            { ok: true, key, url: `/media/${key}`, size: file.size, contentType: format.contentType },
            201
          );
        }

        if (pathname === '/api/admin/media' && method === 'DELETE') {
          if (!env.MEDIA && !env.DB) return jsonResponse({ error: 'Penyimpanan D1/R2 belum terhubung.' }, 503);
          let body;
          try {
            body = await request.json();
          } catch {
            return jsonResponse({ error: 'Payload JSON tidak valid.' }, 400);
          }
          let key = String(body.key || body.url || '').trim();
          if (key.startsWith('/media/')) key = key.slice('/media/'.length);
          if (!key || key.includes('..')) return jsonResponse({ error: 'Key media tidak valid.' }, 400);

          if (env.MEDIA) {
            await env.MEDIA.delete(key);
          } else {
            await deleteMediaFromD1(env.DB, key);
          }
          logEvent('info', 'admin_media_deleted', { key });
          return jsonResponse({ ok: true, key });
        }

        return jsonResponse({ error: 'Endpoint admin tidak ditemukan.' }, 404);
      }

      /* ----------------------------------------------------------------------
         5. STATIC ASSETS FALLBACK
         ---------------------------------------------------------------------- */
      if (env.ASSETS) {
        return env.ASSETS.fetch(request);
      }

      return new Response('Not Found', { status: 404 });
    } catch (err) {
      logEvent('error', 'worker_unhandled_error', {
        pathname,
        method,
        message: err?.message || String(err),
      });
      return jsonResponse({ error: 'Terjadi kesalahan internal server.' }, 500);
    }
  },
};

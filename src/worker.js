/**
 * ELInvite Cloudflare Worker
 * - Serves static assets via Workers Static Assets (env.ASSETS)
 * - Provides public API (/api/config, /api/wishes)
 * - Streams optimized WebP media from R2 (/media/*)
 * - Protects Admin CMS API (/api/admin/*) with HMAC-SHA256 signed HttpOnly cookie middleware
 */

const SESSION_COOKIE_NAME = 'elinvite_admin_session';
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days
const MAX_UPLOAD_BYTES = 3 * 1024 * 1024; // 3 MB (WebP is typically < 300 KB)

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
        created_at TEXT NOT NULL
      )
    `),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_wishes_created_at ON wishes (created_at DESC)`),
  ]);
  schemaReady = true;
}

/* ============================================================================
   CRYPTO & AUTH MIDDLEWARE (Web Crypto API — Zero Dependencies)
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

function toBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function getSigningKey(secret) {
  const rawKey = await sha256Bytes(`elinvite-session-key:${secret}`);
  return crypto.subtle.importKey(
    'raw',
    rawKey,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
}

async function createSessionToken(secret) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS;
  const nonceBytes = new Uint8Array(12);
  crypto.getRandomValues(nonceBytes);
  const payload = `${exp}.${toBase64Url(nonceBytes)}`;
  const key = await getSigningKey(secret);
  const sigBuffer = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload));
  const sig = toBase64Url(new Uint8Array(sigBuffer));
  return `${payload}.${sig}`;
}

async function verifySessionToken(token, secret) {
  if (!token || !secret) return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;

  const [expStr, nonce, providedSig] = parts;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) {
    return false;
  }

  const payload = `${expStr}.${nonce}`;
  const key = await getSigningKey(secret);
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
  const cookies = cookieHeader.split(';');
  for (const part of cookies) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return null;
}

function buildSessionCookie(value, requestUrl, maxAge) {
  const isHttps = new URL(requestUrl).protocol === 'https:';
  const attrs = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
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
  return verifySessionToken(token, secret);
}

/* ============================================================================
   MEDIA VALIDATION (WebP Magic Bytes: RIFF....WEBP)
   ============================================================================ */

function isValidWebP(bytes) {
  if (bytes.length < 12) return false;
  // "RIFF" (0..3) and "WEBP" (8..11)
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
         1. R2 MEDIA DELIVERY: GET /media/<key>
         ---------------------------------------------------------------------- */
      if (pathname.startsWith('/media/')) {
        if (method !== 'GET' && method !== 'HEAD') {
          return new Response('Method Not Allowed', { status: 405 });
        }
        if (!env.MEDIA) {
          return jsonResponse({ error: 'R2 bucket MEDIA belum terhubung.' }, 503);
        }

        const key = decodeURIComponent(pathname.slice('/media/'.length));
        if (!key || key.includes('..')) {
          return new Response('Invalid media key', { status: 400 });
        }

        const object = await env.MEDIA.get(key);
        if (!object) {
          return new Response('Media not found', { status: 404 });
        }

        const headers = new Headers();
        object.writeHttpMetadata(headers);
        headers.set('ETag', object.httpEtag);
        headers.set('Cache-Control', 'public, max-age=31536000, immutable');
        if (!headers.has('Content-Type')) {
          headers.set('Content-Type', 'image/webp');
        }

        return new Response(method === 'HEAD' ? null : object.body, { headers });
      }

      /* ----------------------------------------------------------------------
         2. PUBLIC API
         ---------------------------------------------------------------------- */
      if (pathname === '/api/config' && method === 'GET') {
        if (!env.DB) {
          return jsonResponse({ config: null, source: 'fallback' });
        }
        await ensureSchema(env.DB);
        const row = await env.DB.prepare('SELECT data, updated_at FROM site_config WHERE key = ?')
          .bind('main')
          .first();

        if (!row) {
          return jsonResponse({ config: null, source: 'default' });
        }

        return jsonResponse({
          config: JSON.parse(row.data),
          updatedAt: row.updated_at,
          source: 'd1',
        });
      }

      if (pathname === '/api/wishes' && method === 'GET') {
        if (!env.DB) {
          return jsonResponse({ wishes: [], source: 'fallback' });
        }
        await ensureSchema(env.DB);
        const { results } = await env.DB.prepare(
          'SELECT id, name, guests, status, message, created_at FROM wishes ORDER BY id DESC LIMIT 200'
        ).all();

        return jsonResponse({ wishes: results || [], source: 'd1' });
      }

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
          'INSERT INTO wishes (name, guests, status, message, created_at) VALUES (?, ?, ?, ?, ?)'
        )
          .bind(name, guests, status, message, createdAt)
          .run();

        const wish = {
          id: insertResult.meta?.last_row_id,
          name,
          guests,
          status,
          message,
          created_at: createdAt,
        };

        logEvent('info', 'wish_created', { id: wish.id, status });
        return jsonResponse({ ok: true, wish }, 201);
      }

      /* ----------------------------------------------------------------------
         3. ADMIN AUTH ROUTES (NO SESSION REQUIRED YET)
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
        const [providedHash, expectedHash] = await Promise.all([
          sha256Bytes(password),
          sha256Bytes(secret),
        ]);

        if (!timingSafeEqual(providedHash, expectedHash)) {
          logEvent('warn', 'admin_login_failed');
          return jsonResponse({ error: 'Password admin salah.' }, 401);
        }

        const token = await createSessionToken(secret);
        logEvent('info', 'admin_login_success');
        return jsonResponse(
          { ok: true },
          200,
          { 'Set-Cookie': buildSessionCookie(token, request.url, SESSION_TTL_SECONDS) }
        );
      }

      if (pathname === '/api/admin/logout' && method === 'POST') {
        return jsonResponse(
          { ok: true },
          200,
          { 'Set-Cookie': buildSessionCookie('', request.url, 0) }
        );
      }

      if (pathname === '/api/admin/me' && method === 'GET') {
        const secret = getAdminSecret(env);
        const authed = await isAuthenticated(request, env);
        return jsonResponse({
          authenticated: authed,
          configured: Boolean(secret),
          bindings: {
            db: Boolean(env.DB),
            media: Boolean(env.MEDIA),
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

        // PUT /api/admin/config — Save CMS configuration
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

          const config = body.config;
          if (!config || typeof config !== 'object') {
            return jsonResponse({ error: 'Data config tidak valid.' }, 400);
          }

          const updatedAt = new Date().toISOString();
          await env.DB.prepare(
            `INSERT INTO site_config (key, data, updated_at)
             VALUES (?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`
          )
            .bind('main', JSON.stringify(config), updatedAt)
            .run();

          logEvent('info', 'admin_config_updated', { updatedAt });
          return jsonResponse({ ok: true, updatedAt });
        }

        // POST /api/admin/config/reset — Reset config back to defaults
        if (pathname === '/api/admin/config/reset' && method === 'POST') {
          if (!env.DB) {
            return jsonResponse({ error: 'Database D1 belum terhubung.' }, 503);
          }
          await ensureSchema(env.DB);
          await env.DB.prepare('DELETE FROM site_config WHERE key = ?').bind('main').run();
          logEvent('info', 'admin_config_reset');
          return jsonResponse({ ok: true });
        }

        // GET /api/admin/wishes — List wishes + RSVP summary stats
        if (pathname === '/api/admin/wishes' && method === 'GET') {
          if (!env.DB) {
            return jsonResponse({ wishes: [], stats: { total: 0, hadir: 0, berhalangan: 0 } });
          }
          await ensureSchema(env.DB);
          const { results } = await env.DB.prepare(
            'SELECT id, name, guests, status, message, created_at FROM wishes ORDER BY id DESC'
          ).all();
          const wishes = results || [];
          const hadir = wishes.filter((w) => w.status === 'Hadir').length;
          const berhalangan = wishes.filter((w) => w.status === 'Berhalangan').length;

          return jsonResponse({
            wishes,
            stats: { total: wishes.length, hadir, berhalangan },
          });
        }

        // DELETE /api/admin/wishes/:id — Moderate / delete inappropriate wish
        const wishMatch = pathname.match(/^\/api\/admin\/wishes\/(\d+)$/);
        if (wishMatch && method === 'DELETE') {
          if (!env.DB) {
            return jsonResponse({ error: 'Database D1 belum terhubung.' }, 503);
          }
          await ensureSchema(env.DB);
          const id = Number(wishMatch[1]);
          await env.DB.prepare('DELETE FROM wishes WHERE id = ?').bind(id).run();
          logEvent('info', 'admin_wish_deleted', { id });
          return jsonResponse({ ok: true, id });
        }

        // POST /api/admin/upload — Upload WebP image to R2
        if (pathname === '/api/admin/upload' && method === 'POST') {
          if (!env.MEDIA) {
            return jsonResponse(
              { error: 'R2 bucket MEDIA belum terhubung di Cloudflare.' },
              503
            );
          }

          const formData = await request.formData();
          const file = formData.get('file');
          const folderRaw = String(formData.get('folder') || 'uploads')
            .toLowerCase()
            .replace(/[^a-z0-9_-]/g, '');
          const folder = folderRaw || 'uploads';

          if (!file || typeof file === 'string') {
            return jsonResponse({ error: 'File gambar tidak ditemukan.' }, 400);
          }

          if (file.size > MAX_UPLOAD_BYTES) {
            return jsonResponse({ error: 'Ukuran file WebP melebihi batas 3 MB.' }, 413);
          }

          const arrayBuffer = await file.arrayBuffer();
          const bytes = new Uint8Array(arrayBuffer);

          if (!isValidWebP(bytes)) {
            return jsonResponse(
              { error: 'Format file harus WebP yang valid.' },
              400
            );
          }

          const randomId = crypto.randomUUID().slice(0, 8);
          const key = `${folder}/${Date.now()}-${randomId}.webp`;

          await env.MEDIA.put(key, arrayBuffer, {
            httpMetadata: {
              contentType: 'image/webp',
              cacheControl: 'public, max-age=31536000, immutable',
            },
          });

          logEvent('info', 'admin_media_uploaded', { key, size: file.size });
          return jsonResponse({
            ok: true,
            key,
            url: `/media/${key}`,
            size: file.size,
          }, 201);
        }

        // DELETE /api/admin/media — Remove an uploaded WebP image from R2
        if (pathname === '/api/admin/media' && method === 'DELETE') {
          if (!env.MEDIA) {
            return jsonResponse({ error: 'R2 bucket MEDIA belum terhubung.' }, 503);
          }

          let body;
          try {
            body = await request.json();
          } catch {
            return jsonResponse({ error: 'Payload JSON tidak valid.' }, 400);
          }

          let key = String(body.key || body.url || '').trim();
          if (key.startsWith('/media/')) {
            key = key.slice('/media/'.length);
          }

          if (!key || key.includes('..')) {
            return jsonResponse({ error: 'Key media tidak valid.' }, 400);
          }

          await env.MEDIA.delete(key);
          logEvent('info', 'admin_media_deleted', { key });
          return jsonResponse({ ok: true, key });
        }

        return jsonResponse({ error: 'Endpoint admin tidak ditemukan.' }, 404);
      }

      /* ----------------------------------------------------------------------
         5. STATIC ASSETS FALLBACK (index.html, admin/index.html, assets/*)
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

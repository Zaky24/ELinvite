/**
 * ELInvite Admin Dashboard Logic
 * - Auth session via Cloudflare Worker middleware (/api/admin/*)
 * - Section ON/OFF toggles, couple/event/maps/gift CMS editors
 * - Client-side Canvas WebP converter + R2 upload (/api/admin/upload)
 * - Guestbook & RSVP moderation (search + delete inappropriate comments)
 */

document.addEventListener('DOMContentLoaded', async () => {
  const SECTION_METADATA = [
    { key: 'envelope', label: 'Amplop Cover (Splash)', desc: 'Layar sambutan awal sebelum buka undangan' },
    { key: 'hero', label: 'Beranda & Foto Utama', desc: 'Nama pasangan, foto utama, ayat & pepatah' },
    { key: 'mempelai', label: 'Section Mempelai', desc: 'Kartu profil Marapulai & Anak Daro' },
    { key: 'mempelaiPhotos', label: 'Foto Individu Mempelai', desc: 'Tampilkan foto masing-masing di kartu mempelai' },
    { key: 'waktu', label: 'Countdown & Kalender', desc: 'Hitung mundur & tombol simpan kalender' },
    { key: 'acara', label: 'Rangkaian Acara', desc: 'Kartu jadwal prosesi adat & resepsi' },
    { key: 'maps', label: 'Peta Google Maps', desc: 'Peta embed & tombol petunjuk arah' },
    { key: 'keluarga', label: 'Keluarga Besar', desc: 'Daftar Ninik Mamak, Bako & Induak Bako' },
    { key: 'galeri', label: 'Galeri Momen Bahagia', desc: 'Grid foto + Lightbox & menu Galeri' },
    { key: 'rsvp', label: 'Formulir RSVP', desc: 'Form konfirmasi kehadiran & kirim ucapan' },
    { key: 'rsvpWhatsapp', label: 'Tombol WA di RSVP', desc: 'Tampilkan tombol konfirmasi via WhatsApp' },
    { key: 'ucapan', label: 'Buku Tamu & Ucapan', desc: 'Daftar doa & ucapan restu dari tamu' },
    { key: 'hadiah', label: 'Tanda Kasih / Kado', desc: 'Kartu rekening amplop digital' },
    { key: 'giftAddress', label: 'Alamat Kado Fisik', desc: 'Kartu alamat pengiriman hadiah fisik' },
    { key: 'music', label: 'Pemutar Musik Latar', desc: 'Tombol audio melayang di kanan bawah' },
    { key: 'developerCard', label: 'Card Developer Footer', desc: 'Kartu portofolio Ira Zaky Elmar di bawah' },
  ];

  const loginView = document.getElementById('login-view');
  const dashboardView = document.getElementById('dashboard-view');
  const loginForm = document.getElementById('login-form');
  const loginError = document.getElementById('login-error');
  const loginWarning = document.getElementById('login-warning');
  const toastEl = document.getElementById('admin-toast');
  const saveIndicator = document.getElementById('save-indicator');
  const webpStatusEl = document.getElementById('webp-conversion-status');

  let toastTimer = null;
  let config = deepMerge({}, window.ELINVITE_DEFAULT_CONFIG || {});
  let allWishes = [];

  function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = String(str ?? '');
    return div.innerHTML;
  }

  function deepMerge(target, source) {
    if (!source || typeof source !== 'object') return target;
    const output = Array.isArray(target) ? [...target] : { ...target };
    for (const key of Object.keys(source)) {
      const srcVal = source[key];
      const tgtVal = target ? target[key] : undefined;
      if (Array.isArray(srcVal)) {
        output[key] = srcVal.map((item) =>
          item && typeof item === 'object' ? { ...item } : item
        );
      } else if (srcVal && typeof srcVal === 'object' && tgtVal && typeof tgtVal === 'object' && !Array.isArray(tgtVal)) {
        output[key] = deepMerge(tgtVal, srcVal);
      } else if (srcVal !== undefined) {
        output[key] = srcVal;
      }
    }
    return output;
  }

  function showToast(msg, isError = false) {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.classList.toggle('bg-minang-red', isError);
    toastEl.classList.toggle('bg-ink', !isError);
    toastEl.classList.remove('opacity-0', 'pointer-events-none', 'translate-y-4');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl.classList.add('opacity-0', 'pointer-events-none', 'translate-y-4');
    }, 3400);
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function setStatusDot(elId, ok, label) {
    const el = document.getElementById(elId);
    if (!el) return;
    el.innerHTML = `<span class="w-1.5 h-1.5 rounded-full ${ok ? 'bg-emerald-600' : 'bg-amber-500'}"></span>${label}`;
  }

  /* =========================================================================
     1. CLIENT-SIDE IMAGE TO WEBP CONVERTER (HTML5 Canvas)
     ========================================================================= */
  async function convertImageToWebP(file, { maxWidth = 1400, maxHeight = 1800, quality = 0.82 } = {}) {
    const bitmap = await createImageBitmap(file);
    let { width, height } = bitmap;

    const ratio = Math.min(maxWidth / width, maxHeight / height, 1);
    const targetW = Math.round(width * ratio);
    const targetH = Math.round(height * ratio);

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0, targetW, targetH);
    bitmap.close();

    const blob = await new Promise((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error('Browser gagal mengonversi gambar ke WebP.'))),
        'image/webp',
        quality
      );
    });

    const baseName = (file.name || 'image').replace(/\.[^.]+$/, '');
    const webpFile = new File([blob], `${baseName}.webp`, { type: 'image/webp' });
    return {
      file: webpFile,
      originalSize: file.size,
      webpSize: blob.size,
      width: targetW,
      height: targetH,
    };
  }

  async function uploadWebP(file, folder) {
    if (webpStatusEl) webpStatusEl.textContent = 'Mengonversi ke WebP...';
    const converted = await convertImageToWebP(file);
    const summary = `${formatBytes(converted.originalSize)} → ${formatBytes(converted.webpSize)} WebP (${converted.width}×${converted.height})`;
    if (webpStatusEl) webpStatusEl.textContent = `Mengunggah (${summary})...`;

    const formData = new FormData();
    formData.append('file', converted.file);
    formData.append('folder', folder);

    const res = await fetch('/api/admin/upload', {
      method: 'POST',
      body: formData,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (webpStatusEl) webpStatusEl.textContent = '';
      throw new Error(data.error || 'Gagal mengunggah gambar ke Cloudflare R2.');
    }

    if (webpStatusEl) webpStatusEl.textContent = `Selesai: ${summary}`;
    return data;
  }

  /* =========================================================================
     2. AUTH CHECK & LOGIN / LOGOUT
     ========================================================================= */
  async function checkAuth() {
    try {
      const res = await fetch('/api/admin/me', { cache: 'no-store' });
      if (!res.ok) throw new Error('API tidak tersedia');
      const data = await res.json();

      setStatusDot('status-db', data.bindings?.db, data.bindings?.db ? 'D1 Aktif' : 'D1 Belum Terhubung');
      setStatusDot('status-media', data.bindings?.media, data.bindings?.media ? 'R2 Aktif' : 'R2 Belum Terhubung');

      if (!data.configured && loginWarning) {
        loginWarning.textContent =
          'ADMIN_PASSWORD belum diatur di Cloudflare Worker Secrets. Tambahkan secret ADMIN_PASSWORD di Cloudflare Dashboard lalu muat ulang halaman ini.';
        loginWarning.classList.remove('hidden');
      }

      if (data.authenticated) {
        showDashboard();
        await loadAdminData();
      } else {
        showLogin();
      }
    } catch {
      showLogin();
      if (loginWarning) {
        loginWarning.textContent =
          'Backend Cloudflare Worker belum aktif pada alamat ini. Jalankan secara lokal dengan "npx wrangler dev" atau deploy ke Cloudflare Workers terlebih dahulu.';
        loginWarning.classList.remove('hidden');
      }
    }
  }

  function showLogin() {
    loginView.classList.remove('hidden');
    dashboardView.classList.add('hidden');
  }

  function showDashboard() {
    loginView.classList.add('hidden');
    dashboardView.classList.remove('hidden');
  }

  if (loginForm) {
    loginForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      loginError.classList.add('hidden');
      const password = document.getElementById('admin-password').value;
      const btn = document.getElementById('login-submit-btn');
      btn.disabled = true;

      try {
        const res = await fetch('/api/admin/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.error || 'Gagal login.');
        }
        document.getElementById('admin-password').value = '';
        showDashboard();
        await loadAdminData();
        showToast('Berhasil masuk ke ELInvite Admin!');
      } catch (err) {
        loginError.textContent = err.message;
        loginError.classList.remove('hidden');
      } finally {
        btn.disabled = false;
      }
    });
  }

  document.getElementById('btn-logout')?.addEventListener('click', async () => {
    await fetch('/api/admin/logout', { method: 'POST' }).catch(() => {});
    showLogin();
    showToast('Anda telah keluar.');
  });

  /* =========================================================================
     3. TABS
     ========================================================================= */
  const tabBtns = document.querySelectorAll('.tab-btn');
  const tabPanels = document.querySelectorAll('[data-panel]');

  tabBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.getAttribute('data-tab');
      tabBtns.forEach((b) => b.classList.toggle('active', b === btn));
      tabPanels.forEach((p) => p.classList.toggle('hidden', p.getAttribute('data-panel') !== target));
    });
  });

  /* =========================================================================
     4. LOAD & RENDER CONFIG INTO FORMS
     ========================================================================= */
  async function loadAdminData() {
    try {
      const res = await fetch('/api/config', { cache: 'no-store' });
      if (res.ok) {
        const payload = await res.json();
        config = deepMerge(window.ELINVITE_DEFAULT_CONFIG || {}, payload.config || {});
      }
    } catch {}

    renderFormFromConfig();
    await loadAdminWishes();
  }

  function setVal(id, value) {
    const el = document.getElementById(id);
    if (el) el.value = value ?? '';
  }

  function getVal(id) {
    const el = document.getElementById(id);
    return el ? el.value.trim() : '';
  }

  function isoToDatetimeLocal(iso) {
    if (!iso) return '';
    // Keep YYYY-MM-DDTHH:mm in WIB (+07:00)
    const match = String(iso).match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})/);
    return match ? match[1] : '';
  }

  function extractIframeSrc(input) {
    const trimmed = String(input || '').trim();
    const match = trimmed.match(/src=["']([^"']+)["']/i);
    return match ? match[1] : trimmed;
  }

  function renderFormFromConfig() {
    // 1. Section toggles
    const togglesGrid = document.getElementById('section-toggles-grid');
    togglesGrid.innerHTML = SECTION_METADATA.map((item) => {
      const checked = config.sections?.[item.key] !== false;
      return `
        <label class="flex items-center justify-between gap-3 p-3.5 rounded-xl border border-bronze-border/70 bg-alabaster/60 cursor-pointer hover:border-bronze transition-colors">
          <div>
            <p class="text-sm font-medium text-ink leading-tight">${escapeHtml(item.label)}</p>
            <p class="text-[11px] text-ink-muted mt-0.5">${escapeHtml(item.desc)}</p>
          </div>
          <div class="relative shrink-0">
            <input type="checkbox" class="sr-only toggle-checkbox section-toggle-input" data-section-key="${item.key}" ${checked ? 'checked' : ''}>
            <div class="toggle-track w-10 h-5 rounded-full bg-stone-300 transition-colors p-0.5">
              <div class="toggle-thumb w-4 h-4 rounded-full bg-white shadow transition-transform"></div>
            </div>
          </div>
        </label>
      `;
    }).join('');

    // 2. Meta fields
    [
      'title',
      'monogram',
      'coupleShortName',
      'coverSubtitle',
      'coverDateLine',
      'heroEyebrow',
      'heroSubtitle',
      'heroBadge',
      'quoteText',
      'quoteSource',
      'pepatah',
      'footerSukuLine',
      'footerMessage',
    ].forEach((k) => setVal(`meta-${k}`, config.meta?.[k]));

    // 3. Groom & Bride
    const personKeys = [
      'role',
      'name',
      'gelar',
      'suku',
      'childOrder',
      'father',
      'mother',
      'familyNote',
      'ninikMamak',
      'mamakRumah',
      'bako',
      'induakBako',
      'instagram',
    ];
    personKeys.forEach((k) => {
      setVal(`groom-${k}`, config.groom?.[k]);
      setVal(`bride-${k}`, config.bride?.[k]);
    });

    // 4. Countdown, WA, Maps
    setVal('countdown-label', config.countdown?.label);
    setVal('countdown-targetISO', isoToDatetimeLocal(config.countdown?.targetISO));
    setVal('rsvp-whatsappNumber', config.rsvp?.whatsappNumber);

    setVal('maps-title', config.maps?.title);
    setVal('maps-address', config.maps?.address);
    setVal('maps-directionsUrl', config.maps?.directionsUrl);
    setVal('maps-embedUrl', config.maps?.embedUrl);

    // 5. Events list
    const eventsList = document.getElementById('events-editor-list');
    eventsList.innerHTML = (config.events || [])
      .map(
        (ev, idx) => `
        <div class="border border-bronze-border/70 rounded-xl p-4 bg-alabaster/50 space-y-2.5" data-event-index="${idx}">
          <div class="flex items-center justify-between pb-2 border-b border-bronze-border/40">
            <span class="font-serif text-base text-ink">Prosesi #${idx + 1}</span>
            <label class="inline-flex items-center gap-1.5 text-xs text-ink-muted cursor-pointer">
              <input type="checkbox" class="event-enabled accent-[#9E7D53]" ${ev.enabled !== false ? 'checked' : ''}>
              <span>Aktif</span>
            </label>
          </div>
          <input type="text" class="field-input event-title" placeholder="Nama Acara" value="${escapeHtml(ev.title)}">
          <input type="text" class="field-input event-subtitle" placeholder="Subjudul" value="${escapeHtml(ev.subtitle)}">
          <input type="text" class="field-input event-date" placeholder="Hari, Tanggal" value="${escapeHtml(ev.date)}">
          <input type="text" class="field-input event-time" placeholder="Jam (cth: 08.00 - 10.00 WIB)" value="${escapeHtml(ev.time)}">
          <input type="text" class="field-input event-venue" placeholder="Nama Tempat" value="${escapeHtml(ev.venue)}">
          <input type="text" class="field-input event-address" placeholder="Alamat Tempat" value="${escapeHtml(ev.address)}">
          <input type="text" class="field-input event-dresscode" placeholder="Dresscode / Busana" value="${escapeHtml(ev.dresscode)}">
          <input type="text" class="field-input event-badge" placeholder="Label Bawah (cth: Terbuka Untuk Tamu)" value="${escapeHtml(ev.badge)}">
        </div>
      `
      )
      .join('');

    // 6. Gifts
    const giftsList = document.getElementById('gifts-editor-list');
    giftsList.innerHTML = (config.gifts?.accounts || [])
      .map(
        (acc, idx) => `
        <div class="border border-bronze-border/70 rounded-xl p-4 bg-alabaster/50 space-y-2.5" data-gift-index="${idx}">
          <div class="flex items-center justify-between pb-2 border-b border-bronze-border/40">
            <span class="font-serif text-base text-ink">Rekening #${idx + 1}</span>
            <label class="inline-flex items-center gap-1.5 text-xs text-ink-muted cursor-pointer">
              <input type="checkbox" class="gift-enabled accent-[#9E7D53]" ${acc.enabled !== false ? 'checked' : ''}>
              <span>Aktif</span>
            </label>
          </div>
          <div class="grid grid-cols-2 gap-2">
            <input type="text" class="field-input gift-bankCode" placeholder="Kode Bank (BCA/BRI)" value="${escapeHtml(acc.bankCode)}">
            <input type="text" class="field-input gift-bankName" placeholder="Nama Bank" value="${escapeHtml(acc.bankName)}">
          </div>
          <input type="text" class="field-input gift-roleLabel" placeholder="Label (cth: Nomor Rekening Marapulai:)" value="${escapeHtml(acc.roleLabel)}">
          <input type="text" class="field-input gift-number" placeholder="Nomor Rekening" value="${escapeHtml(acc.number)}">
          <input type="text" class="field-input gift-holder" placeholder="Atas Nama" value="${escapeHtml(acc.holder)}">
        </div>
      `
      )
      .join('');

    setVal('gifts-address', config.gifts?.address);
    setVal('gifts-recipient', config.gifts?.recipient);

    // 7. Single photos previews
    renderSinglePhotoPreview('heroImage', config.meta?.heroImage);
    renderSinglePhotoPreview('groomPhoto', config.groom?.photo);
    renderSinglePhotoPreview('bridePhoto', config.bride?.photo);

    // 8. Gallery manager
    renderGalleryManager();
  }

  function resolvePreviewUrl(url) {
    if (!url) return '';
    if (/^(https?:|data:|\/)/i.test(url)) return url;
    return `../${url}`;
  }

  function renderSinglePhotoPreview(target, url) {
    setVal(`input-${target}`, url || '');
    const img = document.getElementById(`preview-${target}`);
    if (img) img.src = resolvePreviewUrl(url);
  }

  function renderGalleryManager() {
    const grid = document.getElementById('gallery-manager-grid');
    const items = config.gallery || [];
    if (!items.length) {
      grid.innerHTML =
        '<p class="col-span-full text-center text-xs text-ink-muted py-8 border border-dashed border-bronze-border rounded-xl">Belum ada foto di galeri. Klik "+ Tambah Foto Galeri (WebP)" untuk mengunggah.</p>';
      return;
    }

    grid.innerHTML = items
      .map(
        (item, idx) => `
        <div class="border border-bronze-border/70 rounded-xl p-3 bg-alabaster/50 space-y-2.5" data-gallery-idx="${idx}">
          <div class="aspect-[4/5] rounded-lg overflow-hidden border border-bronze-border bg-alabaster-surface relative">
            <img src="${escapeHtml(resolvePreviewUrl(item.src))}" alt="${escapeHtml(item.caption)}" class="w-full h-full object-cover">
            <button type="button" class="btn-delete-gallery absolute top-2 right-2 px-2.5 py-1 rounded-full bg-minang-red/90 hover:bg-minang-red text-white text-[11px] font-medium shadow" data-idx="${idx}">
              Hapus
            </button>
          </div>
          <input type="text" class="field-input text-xs gallery-caption-input" data-idx="${idx}" placeholder="Caption foto..." value="${escapeHtml(item.caption)}">
        </div>
      `
      )
      .join('');
  }

  /* =========================================================================
     5. MEDIA UPLOAD HANDLERS (AUTO-WEBP -> R2)
     ========================================================================= */
  ['heroImage', 'groomPhoto', 'bridePhoto'].forEach((target) => {
    document.getElementById(`input-${target}`)?.addEventListener('change', (e) => {
      renderSinglePhotoPreview(target, e.target.value.trim());
    });
  });

  document.querySelectorAll('.single-photo-upload').forEach((input) => {
    input.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const target = input.getAttribute('data-target');
      const folder = input.getAttribute('data-folder') || 'uploads';

      try {
        const uploaded = await uploadWebP(file, folder);
        renderSinglePhotoPreview(target, uploaded.url);
        showToast('Foto berhasil dikonversi ke WebP & diunggah! Klik Simpan Perubahan.');
      } catch (err) {
        showToast(err.message, true);
      } finally {
        input.value = '';
      }
    });
  });

  document.getElementById('gallery-upload-input')?.addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;
    config.gallery = config.gallery || [];

    let successCount = 0;
    for (const file of files) {
      try {
        const uploaded = await uploadWebP(file, 'gallery');
        const cleanName = (file.name || 'Momen Bahagia').replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ');
        config.gallery.push({ src: uploaded.url, caption: cleanName });
        successCount++;
      } catch (err) {
        showToast(`Gagal upload ${file.name}: ${err.message}`, true);
      }
    }

    if (successCount > 0) {
      renderGalleryManager();
      showToast(`${successCount} foto dikonversi ke WebP & ditambahkan ke galeri! Klik Simpan Perubahan.`);
    }
    e.target.value = '';
  });

  document.getElementById('gallery-manager-grid')?.addEventListener('input', (e) => {
    if (!e.target.classList.contains('gallery-caption-input')) return;
    const idx = Number(e.target.getAttribute('data-idx'));
    if (config.gallery?.[idx]) {
      config.gallery[idx].caption = e.target.value;
    }
  });

  document.getElementById('gallery-manager-grid')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('.btn-delete-gallery');
    if (!btn) return;
    const idx = Number(btn.getAttribute('data-idx'));
    const item = config.gallery?.[idx];
    if (!item) return;

    if (item.src && item.src.startsWith('/media/')) {
      await fetch('/api/admin/media', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: item.src }),
      }).catch(() => {});
    }

    config.gallery.splice(idx, 1);
    renderGalleryManager();
    showToast('Foto dihapus dari galeri. Klik Simpan Perubahan untuk menyimpan.');
  });

  /* =========================================================================
     6. COLLECT & SAVE CONFIG TO D1
     ========================================================================= */
  function collectConfigFromForm() {
    const next = deepMerge({}, config);

    // Section toggles
    next.sections = next.sections || {};
    document.querySelectorAll('.section-toggle-input').forEach((input) => {
      const key = input.getAttribute('data-section-key');
      next.sections[key] = input.checked;
    });

    // Meta
    next.meta = {
      ...next.meta,
      title: getVal('meta-title'),
      monogram: getVal('meta-monogram'),
      coupleShortName: getVal('meta-coupleShortName'),
      coverSubtitle: getVal('meta-coverSubtitle'),
      coverDateLine: getVal('meta-coverDateLine'),
      heroEyebrow: getVal('meta-heroEyebrow'),
      heroSubtitle: getVal('meta-heroSubtitle'),
      heroBadge: getVal('meta-heroBadge'),
      heroImage: getVal('input-heroImage'),
      quoteText: getVal('meta-quoteText'),
      quoteSource: getVal('meta-quoteSource'),
      pepatah: getVal('meta-pepatah'),
      footerSukuLine: getVal('meta-footerSukuLine'),
      footerMessage: getVal('meta-footerMessage'),
    };

    // Groom & Bride
    const personKeys = [
      'role',
      'name',
      'gelar',
      'suku',
      'childOrder',
      'father',
      'mother',
      'familyNote',
      'ninikMamak',
      'mamakRumah',
      'bako',
      'induakBako',
      'instagram',
    ];
    personKeys.forEach((k) => {
      next.groom[k] = getVal(`groom-${k}`);
      next.bride[k] = getVal(`bride-${k}`);
    });
    next.groom.photo = getVal('input-groomPhoto');
    next.bride.photo = getVal('input-bridePhoto');

    // Countdown & RSVP
    const dtLocal = getVal('countdown-targetISO');
    next.countdown = {
      ...next.countdown,
      label: getVal('countdown-label'),
      targetISO: dtLocal ? `${dtLocal}:00+07:00` : next.countdown?.targetISO,
      calendarTitle: `Baralek Gadang: ${next.meta.coupleShortName || 'Pernikahan'}`,
      calendarLocation: getVal('maps-address') || getVal('maps-title'),
    };

    next.rsvp = {
      whatsappNumber: getVal('rsvp-whatsappNumber').replace(/[^0-9]/g, ''),
    };

    // Maps (auto-extract src if user pasted full <iframe>)
    const cleanEmbed = extractIframeSrc(getVal('maps-embedUrl'));
    setVal('maps-embedUrl', cleanEmbed);
    next.maps = {
      title: getVal('maps-title'),
      address: getVal('maps-address'),
      directionsUrl: getVal('maps-directionsUrl'),
      embedUrl: cleanEmbed,
    };

    // Events
    next.events = Array.from(document.querySelectorAll('[data-event-index]')).map((card) => ({
      enabled: card.querySelector('.event-enabled').checked,
      title: card.querySelector('.event-title').value.trim(),
      subtitle: card.querySelector('.event-subtitle').value.trim(),
      date: card.querySelector('.event-date').value.trim(),
      time: card.querySelector('.event-time').value.trim(),
      venue: card.querySelector('.event-venue').value.trim(),
      address: card.querySelector('.event-address').value.trim(),
      dresscode: card.querySelector('.event-dresscode').value.trim(),
      badge: card.querySelector('.event-badge').value.trim(),
    }));

    // Gifts
    next.gifts = {
      accounts: Array.from(document.querySelectorAll('[data-gift-index]')).map((card) => ({
        enabled: card.querySelector('.gift-enabled').checked,
        bankCode: card.querySelector('.gift-bankCode').value.trim(),
        bankName: card.querySelector('.gift-bankName').value.trim(),
        roleLabel: card.querySelector('.gift-roleLabel').value.trim(),
        number: card.querySelector('.gift-number').value.trim(),
        holder: card.querySelector('.gift-holder').value.trim(),
      })),
      address: getVal('gifts-address'),
      recipient: getVal('gifts-recipient'),
    };

    return next;
  }

  document.getElementById('btn-save-all')?.addEventListener('click', async () => {
    const btn = document.getElementById('btn-save-all');
    btn.disabled = true;
    saveIndicator.textContent = 'Menyimpan...';

    try {
      const updatedConfig = collectConfigFromForm();
      const res = await fetch('/api/admin/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ config: updatedConfig }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Gagal menyimpan konfigurasi.');

      config = updatedConfig;
      saveIndicator.textContent = 'Tersimpan';
      showToast('Semua perubahan berhasil disimpan ke Cloudflare D1!');
    } catch (err) {
      saveIndicator.textContent = '';
      showToast(err.message, true);
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('btn-reset-default')?.addEventListener('click', async () => {
    if (!confirm('Reset semua pengaturan kembali ke default awal? Data ucapan tamu tidak akan dihapus.')) return;
    try {
      const res = await fetch('/api/admin/config/reset', { method: 'POST' });
      if (!res.ok) throw new Error('Gagal mereset konfigurasi.');
      config = deepMerge({}, window.ELINVITE_DEFAULT_CONFIG || {});
      renderFormFromConfig();
      showToast('Konfigurasi direset ke default.');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  /* =========================================================================
     7. WISHES & RSVP MODERATION
     ========================================================================= */
  async function loadAdminWishes() {
    try {
      const res = await fetch('/api/admin/wishes', { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      allWishes = data.wishes || [];
      document.getElementById('stat-total').textContent = data.stats?.total ?? allWishes.length;
      document.getElementById('stat-hadir').textContent = data.stats?.hadir ?? 0;
      document.getElementById('stat-berhalangan').textContent = data.stats?.berhalangan ?? 0;
      document.getElementById('wishes-count-badge').textContent = allWishes.length;
      renderAdminWishes();
    } catch {}
  }

  function renderAdminWishes() {
    const listEl = document.getElementById('admin-wishes-list');
    const query = (document.getElementById('wishes-search')?.value || '').trim().toLowerCase();
    const filtered = query
      ? allWishes.filter(
          (w) =>
            (w.name || '').toLowerCase().includes(query) ||
            (w.message || '').toLowerCase().includes(query)
        )
      : allWishes;

    if (!filtered.length) {
      listEl.innerHTML =
        '<p class="text-center text-xs text-ink-muted py-8">Tidak ada ucapan yang ditemukan.</p>';
      return;
    }

    listEl.innerHTML = filtered
      .map((w) => {
        const isHadir = w.status === 'Hadir';
        const dateLabel = w.created_at
          ? new Date(w.created_at).toLocaleString('id-ID', {
              day: '2-digit',
              month: 'short',
              year: 'numeric',
              hour: '2-digit',
              minute: '2-digit',
            })
          : '';
        return `
          <div class="border border-bronze-border/70 rounded-xl p-4 bg-alabaster/50 flex flex-col sm:flex-row sm:items-start justify-between gap-3">
            <div class="space-y-1">
              <div class="flex flex-wrap items-center gap-2">
                <span class="font-serif text-base text-ink font-medium">${escapeHtml(w.name)}</span>
                <span class="text-[11px] px-2 py-0.5 rounded-full ${isHadir ? 'bg-sage-light text-sage' : 'bg-stone-200 text-ink-muted'}">${escapeHtml(w.status)}</span>
                <span class="text-[11px] text-ink-muted">${escapeHtml(w.guests)}</span>
                <span class="text-[11px] text-ink-muted">• ${escapeHtml(dateLabel)}</span>
              </div>
              <p class="text-sm text-ink-body leading-relaxed">${escapeHtml(w.message)}</p>
            </div>
            <button type="button" class="btn-delete-wish shrink-0 px-3 py-1.5 rounded-full border border-minang-red/40 text-minang-red hover:bg-minang-red hover:text-white text-xs font-medium transition-colors" data-id="${w.id}">
              Hapus
            </button>
          </div>
        `;
      })
      .join('');
  }

  document.getElementById('wishes-search')?.addEventListener('input', renderAdminWishes);
  document.getElementById('btn-refresh-wishes')?.addEventListener('click', loadAdminWishes);

  document.getElementById('admin-wishes-list')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('.btn-delete-wish');
    if (!btn) return;
    const id = btn.getAttribute('data-id');
    if (!confirm('Hapus ucapan ini secara permanen?')) return;

    btn.disabled = true;
    try {
      const res = await fetch(`/api/admin/wishes/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      if (!res.ok) throw new Error('Gagal menghapus ucapan.');
      showToast('Ucapan berhasil dihapus.');
      await loadAdminWishes();
    } catch (err) {
      showToast(err.message, true);
      btn.disabled = false;
    }
  });

  await checkAuth();
});

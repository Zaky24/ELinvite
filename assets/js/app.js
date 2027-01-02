/**
 * Main Application Logic: ELInvite (Dynamic CMS-Hydrated Wedding Invitation)
 * - Hydrates all sections, content, media, and visibility toggles from /api/config (Cloudflare D1)
 *   with automatic fallback to window.ELINVITE_DEFAULT_CONFIG
 * - Persists RSVP & Guestbook wishes to /api/wishes (Cloudflare D1) with localStorage fallback
 * - Handles ambient petals, audio player, countdown, calendar export, lightbox, and scroll spy
 */

document.addEventListener('DOMContentLoaded', async () => {
  /* =========================================================================
     0. UTILITIES
     ========================================================================= */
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
        output[key] = srcVal;
      } else if (srcVal && typeof srcVal === 'object' && tgtVal && typeof tgtVal === 'object' && !Array.isArray(tgtVal)) {
        output[key] = deepMerge(tgtVal, srcVal);
      } else if (srcVal !== undefined) {
        output[key] = srcVal;
      }
    }
    return output;
  }

  function setText(id, text) {
    const el = document.getElementById(id);
    if (el) el.textContent = text ?? '';
  }

  function toggleEl(el, visible) {
    if (!el) return;
    el.classList.toggle('hidden', !visible);
  }

  function formatRelativeTime(isoString) {
    if (!isoString) return 'Baru saja';
    const date = new Date(isoString);
    if (Number.isNaN(date.getTime())) return String(isoString);
    const diffSec = Math.floor((Date.now() - date.getTime()) / 1000);
    if (diffSec < 60) return 'Baru saja';
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)} menit yang lalu`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} jam yang lalu`;
    if (diffSec < 86400 * 7) return `${Math.floor(diffSec / 86400)} hari yang lalu`;
    return date.toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' });
  }

  /* =========================================================================
     1. LOAD LIVE CONFIG FROM /api/config (D1) OR FALLBACK
     ========================================================================= */
  const defaultConfig = window.ELINVITE_DEFAULT_CONFIG || {};
  let siteConfig = deepMerge({}, defaultConfig);

  try {
    const res = await fetch('/api/config', { cache: 'no-store' });
    if (res.ok) {
      const payload = await res.json();
      if (payload && payload.config) {
        siteConfig = deepMerge(defaultConfig, payload.config);
      }
    }
  } catch {
    // Offline / static file preview fallback: check localStorage preview override if any
    try {
      const localCfg = localStorage.getItem('elinvite_local_config');
      if (localCfg) {
        siteConfig = deepMerge(defaultConfig, JSON.parse(localCfg));
      }
    } catch {}
  }

  /* =========================================================================
     2. HYDRATE ALL SECTIONS & VISIBILITY FROM CONFIG
     ========================================================================= */
  const { meta, sections, groom, bride, countdown, events, maps, gallery, rsvp, gifts, music } = siteConfig;

  // Document title
  if (meta?.title) document.title = meta.title;

  // Cover & Hero
  setText('cover-monogram', meta?.monogram);
  setText('cover-subtitle', meta?.coverSubtitle);
  setText('cover-couple-name', meta?.coupleShortName);
  setText('cover-date-line', meta?.coverDateLine);

  setText('hero-eyebrow', meta?.heroEyebrow);
  setText('hero-couple-name', meta?.coupleShortName);
  setText('hero-subtitle', meta?.heroSubtitle);
  setText('hero-badge', meta?.heroBadge);
  setText('hero-quote-text', meta?.quoteText);
  setText('hero-quote-source', meta?.quoteSource);
  setText('hero-pepatah', meta?.pepatah);

  const heroPhotoEl = document.getElementById('hero-photo');
  if (heroPhotoEl && meta?.heroImage) {
    heroPhotoEl.src = meta.heroImage;
    heroPhotoEl.alt = `Potret Pengantin ${meta.coupleShortName || ''}`;
  }

  // Footer
  setText('footer-monogram', meta?.monogram);
  setText('footer-title', meta?.footerTitle);
  setText('footer-message', meta?.footerMessage);
  setText('footer-couple-name', meta?.coupleShortName);
  setText('footer-suku-line', meta?.footerSukuLine);

  // Groom & Bride
  function hydratePerson(prefix, person) {
    if (!person) return;
    setText(`${prefix}-role`, person.role);
    setText(`${prefix}-name`, person.name);
    setText(`${prefix}-suku`, person.suku);
    setText(`${prefix}-child-order`, person.childOrder);
    setText(`${prefix}-father`, person.father);
    setText(`${prefix}-mother`, person.mother);
    setText(`${prefix}-family-note`, person.familyNote);

    const photoWrap = document.getElementById(`${prefix}-photo-wrap`);
    const photoEl = document.getElementById(`${prefix}-photo`);
    const showPhoto = Boolean(sections?.mempelaiPhotos && person.photo);
    toggleEl(photoWrap, showPhoto);
    if (photoEl && person.photo) {
      photoEl.src = person.photo;
      photoEl.alt = `Foto ${person.role || ''} ${person.name || ''}`;
    }

    const gelarWrap = document.getElementById(`${prefix}-gelar-wrap`);
    const gelarEl = document.getElementById(`${prefix}-gelar`);
    if (person.gelar && person.gelar.trim()) {
      if (gelarEl) gelarEl.textContent = person.gelar.trim();
      toggleEl(gelarWrap, true);
    } else {
      toggleEl(gelarWrap, false);
    }

    const igLink = document.getElementById(`${prefix}-ig-link`);
    const igHandle = document.getElementById(`${prefix}-ig-handle`);
    if (person.instagram && person.instagram.trim()) {
      const clean = person.instagram.trim().replace(/^@/, '');
      if (igLink) igLink.href = `https://instagram.com/${encodeURIComponent(clean)}`;
      if (igHandle) igHandle.textContent = `@${clean}`;
      toggleEl(igLink, true);
    } else {
      toggleEl(igLink, false);
    }
  }

  hydratePerson('groom', groom);
  hydratePerson('bride', bride);

  // Keluarga Besar lists
  function renderFamilyList(titleId, listId, roleLabel, person) {
    if (!person) return;
    setText(titleId, `Keluarga ${roleLabel} (${person.suku || ''})`);
    const listEl = document.getElementById(listId);
    if (!listEl) return;

    const rows = [
      { label: 'Orang Tua', val: [person.father, person.mother].filter(Boolean).join(' & ') },
      { label: 'Ninik Mamak', val: person.ninikMamak },
      { label: 'Mamak Rumah', val: person.mamakRumah },
      { label: 'Bako', val: person.bako },
      { label: 'Induak Bako', val: person.induakBako },
    ].filter((r) => r.val && r.val.trim() !== '');

    listEl.innerHTML = rows
      .map((r) => `<li><strong class="text-ink">${escapeHtml(r.label)}:</strong> ${escapeHtml(r.val)}</li>`)
      .join('');
  }

  renderFamilyList('family-groom-title', 'family-groom-list', groom?.role || 'Marapulai', groom);
  renderFamilyList('family-bride-title', 'family-bride-list', bride?.role || 'Anak Daro', bride);

  // Events grid
  const eventsGrid = document.getElementById('events-grid');
  if (eventsGrid && Array.isArray(events)) {
    const activeEvents = events.filter((ev) => ev && ev.enabled !== false);
    const icons = [
      '<svg class="w-6 h-6 stroke-current fill-none stroke-[1.5]" viewBox="0 0 24 24"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/></svg>',
      '<svg class="w-6 h-6 stroke-current fill-none stroke-[1.5]" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>',
      '<svg class="w-6 h-6 stroke-current fill-none stroke-[1.5]" viewBox="0 0 24 24"><path d="M18 8h1a4 4 0 0 1 0 8h-1"/><path d="M2 8h16v9a4 4 0 0 1-4 4H6a4 4 0 0 1-4-4V8z"/><line x1="6" y1="1" x2="6" y2="4"/><line x1="10" y1="1" x2="10" y2="4"/><line x1="14" y1="1" x2="14" y2="4"/></svg>',
    ];

    eventsGrid.className = `grid grid-cols-1 ${activeEvents.length === 1 ? 'max-w-md mx-auto' : activeEvents.length === 2 ? 'md:grid-cols-2 max-w-3xl mx-auto' : 'md:grid-cols-3'} gap-8 mb-12`;
    eventsGrid.innerHTML = activeEvents
      .map((ev, idx) => {
        const iconColor = idx === 0 ? 'text-minang-red' : 'text-bronze';
        const badgeStyle =
          idx === activeEvents.length - 1
            ? 'bg-bronze-light/40 text-bronze-deep'
            : 'bg-sage-light text-sage';
        return `
          <div class="journal-card rounded-2xl p-7 relative flex flex-col justify-between reveal-on-scroll revealed">
            <div>
              <div class="w-12 h-12 rounded-full bg-alabaster-surface border border-bronze-border flex items-center justify-center ${iconColor} mb-5">
                ${icons[idx % icons.length]}
              </div>
              <h3 class="font-serif text-xl text-ink font-medium tracking-wide mb-1">${escapeHtml(ev.title)}</h3>
              <p class="text-xs text-bronze tracking-wider uppercase mb-5">${escapeHtml(ev.subtitle)}</p>
              <div class="space-y-3 text-xs text-ink-body mb-6">
                ${ev.date || ev.time ? `<div>${ev.date ? `<p class="font-medium text-ink">${escapeHtml(ev.date)}</p>` : ''}${ev.time ? `<p class="text-ink-muted">${escapeHtml(ev.time)}</p>` : ''}</div>` : ''}
                ${ev.venue || ev.address ? `<div>${ev.venue ? `<p class="font-medium text-ink">${escapeHtml(ev.venue)}</p>` : ''}${ev.address ? `<p class="text-ink-muted leading-relaxed">${escapeHtml(ev.address)}</p>` : ''}</div>` : ''}
                ${ev.dresscode ? `<div><p class="font-medium text-ink">Busana:</p><p class="text-ink-muted">${escapeHtml(ev.dresscode)}</p></div>` : ''}
              </div>
            </div>
            ${ev.badge ? `<div class="pt-4 border-t border-bronze-border/40"><span class="inline-block px-3 py-1 ${badgeStyle} text-xs rounded-full font-medium">${escapeHtml(ev.badge)}</span></div>` : ''}
          </div>
        `;
      })
      .join('');
  }

  // Maps
  setText('maps-title', maps?.title || 'Lokasi Acara');
  setText('maps-address', maps?.address || '');
  const mapsDirLink = document.getElementById('maps-directions-link');
  if (mapsDirLink && maps?.directionsUrl) mapsDirLink.href = maps.directionsUrl;
  const mapsIframe = document.getElementById('maps-iframe');
  if (mapsIframe && maps?.embedUrl) mapsIframe.src = maps.embedUrl;
  toggleEl(document.getElementById('maps-card'), sections?.maps !== false);

  // Gifts / Bank accounts
  const giftAccountsGrid = document.getElementById('gift-accounts-grid');
  if (giftAccountsGrid && Array.isArray(gifts?.accounts)) {
    const activeAccounts = gifts.accounts.filter((a) => a && a.enabled !== false);
    giftAccountsGrid.className = `grid grid-cols-1 ${activeAccounts.length === 1 ? 'max-w-md mx-auto' : 'md:grid-cols-2'} gap-8 mb-12 text-left`;
    giftAccountsGrid.innerHTML = activeAccounts
      .map((acc, idx) => {
        const accId = `gift-account-${idx}`;
        const hasNumber = Boolean(acc.number && acc.number.trim());
        return `
          <div class="journal-card rounded-2xl p-8 relative flex flex-col justify-between reveal-on-scroll revealed">
            <div>
              <div class="flex items-center justify-between mb-6">
                <span class="font-serif text-xl font-bold tracking-wider text-ink">${escapeHtml(acc.bankCode || 'BANK')}</span>
                <span class="text-xs uppercase tracking-widest text-bronze px-2.5 py-1 rounded-full bg-alabaster-surface border border-bronze-border">${escapeHtml(acc.bankName || '')}</span>
              </div>
              <p class="text-xs text-ink-muted mb-1">${escapeHtml(acc.roleLabel || 'Nomor Rekening:')}</p>
              <p id="${accId}" class="font-serif ${hasNumber ? 'text-2xl text-ink font-semibold tracking-wider' : 'text-lg text-ink-muted italic tracking-wide'} mb-2">
                ${hasNumber ? escapeHtml(acc.number) : 'Akan diinformasikan segera'}
              </p>
              <p class="text-xs text-ink-muted mb-6">a/n <strong class="text-ink font-medium">${escapeHtml(acc.holder || '')}</strong></p>
            </div>
            ${
              hasNumber
                ? `<button type="button" class="copy-btn w-full py-2.5 px-4 rounded-xl border border-bronze-border bg-alabaster hover:bg-bronze hover:text-alabaster text-ink text-xs font-sans font-medium tracking-wide transition-all flex items-center justify-center gap-2" data-target="${accId}" data-label="Nomor Rekening ${escapeHtml(acc.bankCode || '')}">
                    <svg class="w-4 h-4 stroke-current fill-none stroke-2" viewBox="0 0 24 24"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
                    <span>Salin Nomor Rekening</span>
                  </button>`
                : ''
            }
          </div>
        `;
      })
      .join('');
  }

  // Gift physical address
  const giftAddressCard = document.getElementById('gift-address-card');
  const giftAddressEl = document.getElementById('gift-address');
  const giftAddressCopyBtn = document.getElementById('gift-address-copy-btn');
  toggleEl(giftAddressCard, sections?.giftAddress !== false);
  if (giftAddressEl) {
    if (gifts?.address && gifts.address.trim()) {
      giftAddressEl.innerHTML = `${escapeHtml(gifts.address)}${gifts.recipient ? `<br><span class="text-xs text-ink font-medium mt-1 inline-block">(${escapeHtml(gifts.recipient)})</span>` : ''}`;
      toggleEl(giftAddressCopyBtn, true);
    } else {
      giftAddressEl.textContent = `Alamat pengiriman kado akan diinformasikan segera${gifts?.recipient ? ` (${gifts.recipient})` : ''}.`;
      toggleEl(giftAddressCopyBtn, false);
    }
  }

  // Gallery dynamic render
  const galleryGrid = document.getElementById('gallery-grid');
  const galleryData = Array.isArray(gallery) ? gallery.filter((g) => g && g.src) : [];
  if (galleryGrid) {
    galleryGrid.innerHTML = galleryData
      .map(
        (item, idx) => `
        <div class="gallery-item cursor-pointer overflow-hidden rounded-2xl border border-bronze-border/60 bg-alabaster-surface aspect-[4/5] shadow-sm relative group reveal-on-scroll revealed" data-index="${idx}">
          <img src="${escapeHtml(item.src)}" alt="${escapeHtml(item.caption || 'Foto Galeri')}" class="w-full h-full object-cover transition-transform duration-500 group-hover:scale-105" loading="lazy">
          <div class="absolute inset-0 bg-ink/20 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
            <span class="p-2.5 rounded-full bg-alabaster-card/90 text-bronze shadow"><svg class="w-5 h-5 stroke-current fill-none stroke-2" viewBox="0 0 24 24"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="11" y1="8" x2="11" y2="14"/><line x1="8" y1="11" x2="14" y2="11"/></svg></span>
          </div>
        </div>
      `
      )
      .join('');
  }

  // Section visibility toggles + automatic Bottom Dock syncing
  const sectionKeys = ['hero', 'mempelai', 'waktu', 'acara', 'keluarga', 'galeri', 'rsvp', 'ucapan', 'hadiah'];
  sectionKeys.forEach((key) => {
    const isEnabled = sections?.[key] !== false && (key !== 'galeri' || galleryData.length > 0);
    document.querySelectorAll(`[data-section="${key}"]`).forEach((el) => toggleEl(el, isEnabled));
    document.querySelectorAll(`[data-dock-section="${key}"]`).forEach((el) => toggleEl(el, isEnabled));
  });

  // Envelope, Music, RSVP WA, Developer Card toggles
  const envelopeCover = document.getElementById('envelope-cover');
  if (sections?.envelope === false && envelopeCover) {
    envelopeCover.style.display = 'none';
  }
  toggleEl(document.getElementById('audio-player-aside'), sections?.music !== false);
  toggleEl(document.getElementById('btn-rsvp-whatsapp'), sections?.rsvpWhatsapp !== false && Boolean(rsvp?.whatsappNumber));
  toggleEl(document.getElementById('developer-card'), sections?.developerCard !== false);

  // Audio source & label
  const audioElement = document.getElementById('wedding-audio');
  if (audioElement && music?.src) {
    audioElement.src = music.src;
    audioElement.load();
  }
  setText('audio-status-text', music?.label || 'Musik Minang');

  /* =========================================================================
     3. GUEST CODE VERIFICATION, INVITE-ONLY GATE & URL PERSONALIZATION
     ========================================================================= */
  const urlParams = new URLSearchParams(window.location.search);
  const rawCode = urlParams.get('code') || urlParams.get('k');
  const rawGuest = urlParams.get('to') || urlParams.get('guest') || urlParams.get('nama') || urlParams.get('u');
  const guestNameCover = document.getElementById('guest-name-cover');
  const rsvpNameInput = document.getElementById('rsvp-name');

  let verifiedGuestCode = '';

  if (rawCode && rawCode.trim() !== '') {
    try {
      const gRes = await fetch(`/api/guest?code=${encodeURIComponent(rawCode.trim())}`, { cache: 'no-store' });
      if (gRes.ok) {
        const gData = await gRes.json();
        if (gData.valid && gData.guest) {
          verifiedGuestCode = gData.guest.code;
          if (guestNameCover) guestNameCover.textContent = gData.guest.name;
          if (rsvpNameInput) rsvpNameInput.value = gData.guest.name;
        }
      }
    } catch {}
  }

  if (!verifiedGuestCode && rawGuest && rawGuest.trim() !== '') {
    const formattedGuest = decodeURIComponent(rawGuest.replace(/\+/g, ' ')).trim();
    if (guestNameCover) guestNameCover.textContent = formattedGuest;
    if (rsvpNameInput) rsvpNameInput.value = formattedGuest;
  }

  // Enforce Invite-Only Mode (front cover only if no valid unique guest code)
  const inviteOnlyEnabled = Boolean(siteConfig.security?.inviteOnly);
  if (inviteOnlyEnabled && !verifiedGuestCode) {
    if (envelopeCover) envelopeCover.style.display = 'flex';
    document.body.classList.add('overflow-hidden');
    toggleEl(document.getElementById('open-invitation-btn'), false);
    toggleEl(document.getElementById('open-invitation-hint'), false);
    toggleEl(document.getElementById('invite-only-notice'), true);
    toggleEl(document.querySelector('main'), false);
    toggleEl(document.getElementById('bottom-dock'), false);
    toggleEl(document.getElementById('audio-player-aside'), false);
  }

  /* =========================================================================
     3B. CLOUDFLARE TURNSTILE ANTI-SPAM WIDGET (DYNAMIC)
     ========================================================================= */
  const turnstileEnabled = Boolean(siteConfig.security?.turnstileEnabled && siteConfig.security?.turnstileSiteKey);
  const turnstileWrap = document.getElementById('rsvp-turnstile-wrap');
  let turnstileWidgetId = null;
  let turnstileToken = '';

  if (turnstileEnabled && turnstileWrap) {
    turnstileWrap.classList.remove('hidden');
    window.onElInviteTurnstileLoad = () => {
      if (window.turnstile && turnstileWrap) {
        turnstileWidgetId = window.turnstile.render(turnstileWrap, {
          sitekey: siteConfig.security.turnstileSiteKey,
          action: 'rsvp',
          theme: 'light',
          callback: (token) => {
            turnstileToken = token;
          },
          'expired-callback': () => {
            turnstileToken = '';
          },
          'error-callback': () => {
            turnstileToken = '';
          },
        });
      }
    };
    const tsScript = document.createElement('script');
    tsScript.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=onElInviteTurnstileLoad';
    tsScript.async = true;
    tsScript.defer = true;
    document.head.appendChild(tsScript);
  }

  /* =========================================================================
     4. AMBIENT GOLDEN FLORAL PETALS CANVAS ENGINE
     ========================================================================= */
  const canvas = document.getElementById('petals-canvas');
  if (canvas) {
    const ctx = canvas.getContext('2d');
    let width = (canvas.width = window.innerWidth);
    let height = (canvas.height = window.innerHeight);

    window.addEventListener('resize', () => {
      width = canvas.width = window.innerWidth;
      height = canvas.height = window.innerHeight;
    });

    const petalCount = window.innerWidth < 768 ? 20 : 36;
    const petals = [];
    const colors = [
      'rgba(197, 160, 89, 0.55)',
      'rgba(158, 125, 83, 0.45)',
      'rgba(228, 213, 194, 0.40)',
      'rgba(139, 38, 30, 0.25)',
    ];

    for (let i = 0; i < petalCount; i++) {
      petals.push({
        x: Math.random() * width,
        y: Math.random() * height,
        r: Math.random() * 5 + 3,
        dx: (Math.random() - 0.5) * 0.75 + 0.35,
        dy: Math.random() * 0.8 + 0.6,
        rot: Math.random() * Math.PI * 2,
        rotSpeed: (Math.random() - 0.5) * 0.02,
        color: colors[Math.floor(Math.random() * colors.length)],
        swaySpeed: Math.random() * 0.02 + 0.01,
        swayAmp: Math.random() * 1.5 + 0.5,
        swayPhase: Math.random() * Math.PI * 2,
      });
    }

    let isCanvasRunning = true;
    document.addEventListener('visibilitychange', () => {
      isCanvasRunning = !document.hidden;
    });

    function drawPetal(p) {
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rot);
      ctx.fillStyle = p.color;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.bezierCurveTo(p.r, -p.r * 1.5, p.r * 1.8, p.r * 0.8, 0, p.r * 2.2);
      ctx.bezierCurveTo(-p.r * 1.8, p.r * 0.8, -p.r, -p.r * 1.5, 0, 0);
      ctx.fill();
      ctx.restore();
    }

    function animatePetals() {
      if (isCanvasRunning) {
        ctx.clearRect(0, 0, width, height);
        for (let i = 0; i < petals.length; i++) {
          const p = petals[i];
          p.swayPhase += p.swaySpeed;
          p.x += p.dx + Math.sin(p.swayPhase) * p.swayAmp;
          p.y += p.dy;
          p.rot += p.rotSpeed;

          if (p.y > height + 20) {
            p.y = -20;
            p.x = Math.random() * width;
          }
          if (p.x > width + 20) p.x = -20;
          if (p.x < -20) p.x = width + 20;

          drawPetal(p);
        }
      }
      requestAnimationFrame(animatePetals);
    }

    animatePetals();
  }

  /* =========================================================================
     5. ON-SCROLL REVEAL OBSERVER
     ========================================================================= */
  const revealElements = document.querySelectorAll('.reveal-on-scroll');
  if ('IntersectionObserver' in window) {
    const revealObserver = new IntersectionObserver(
      (entries, observer) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            entry.target.classList.add('revealed');
            observer.unobserve(entry.target);
          }
        });
      },
      { rootMargin: '0px 0px -40px 0px', threshold: 0.12 }
    );
    revealElements.forEach((el) => revealObserver.observe(el));
  } else {
    revealElements.forEach((el) => el.classList.add('revealed'));
  }

  /* =========================================================================
     6. RESILIENT AUDIO ENGINE
     ========================================================================= */
  const audioToggleBtn = document.getElementById('audio-toggle-btn');
  const discIcon = document.getElementById('disc-icon');
  const equalizerBars = document.getElementById('equalizer-bars');
  const audioStatusText = document.getElementById('audio-status-text');

  let isAudioPlaying = false;
  let webAudioCtx = null;
  let synthInterval = null;

  function initWebAudioSynth() {
    if (webAudioCtx) return;
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      webAudioCtx = new AudioCtx();
    } catch {}
  }

  function playSynthChord() {
    if (!webAudioCtx || webAudioCtx.state === 'suspended') return;
    const chords = [
      [293.66, 369.99, 440.0],
      [220.0, 277.18, 329.63],
      [246.94, 293.66, 369.99],
      [196.0, 246.94, 293.66],
    ];
    const now = webAudioCtx.currentTime;
    const chord = chords[Math.floor(Math.random() * chords.length)];
    chord.forEach((freq, idx) => {
      const osc = webAudioCtx.createOscillator();
      const gain = webAudioCtx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(freq, now + idx * 0.18);
      gain.gain.setValueAtTime(0.0001, now + idx * 0.18);
      gain.gain.exponentialRampToValueAtTime(0.08, now + idx * 0.18 + 0.04);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.18 + 1.8);
      osc.connect(gain);
      gain.connect(webAudioCtx.destination);
      osc.start(now + idx * 0.18);
      osc.stop(now + idx * 0.18 + 2.0);
    });
  }

  function updateAudioUI(playing) {
    isAudioPlaying = playing;
    if (playing) {
      if (discIcon) discIcon.classList.add('animate-spin-slow');
      if (equalizerBars) equalizerBars.classList.remove('hidden');
      if (audioStatusText) audioStatusText.textContent = 'Memutar Musik';
    } else {
      if (discIcon) discIcon.classList.remove('animate-spin-slow');
      if (equalizerBars) equalizerBars.classList.add('hidden');
      if (audioStatusText) audioStatusText.textContent = 'Musik Dijeda';
    }
  }

  async function playAudio() {
    if (sections?.music === false) return;
    initWebAudioSynth();
    if (webAudioCtx && webAudioCtx.state === 'suspended') {
      try {
        await webAudioCtx.resume();
      } catch {}
    }
    if (audioElement) {
      audioElement.volume = 0.65;
      const playPromise = audioElement.play();
      if (playPromise !== undefined) {
        playPromise
          .then(() => updateAudioUI(true))
          .catch(() => {
            if (!synthInterval) {
              playSynthChord();
              synthInterval = setInterval(playSynthChord, 3500);
            }
            updateAudioUI(true);
          });
      }
    }
  }

  function pauseAudio() {
    if (audioElement) audioElement.pause();
    if (synthInterval) {
      clearInterval(synthInterval);
      synthInterval = null;
    }
    updateAudioUI(false);
  }

  if (audioToggleBtn) {
    audioToggleBtn.addEventListener('click', () => (isAudioPlaying ? pauseAudio() : playAudio()));
  }

  /* =========================================================================
     7. CEREMONIAL ENVELOPE OPENING
     ========================================================================= */
  const openInvitationBtn = document.getElementById('open-invitation-btn');
  if (openInvitationBtn && envelopeCover) {
    openInvitationBtn.addEventListener('click', () => {
      playAudio();
      envelopeCover.classList.add('unsealed');
      document.body.classList.remove('overflow-hidden');
      setTimeout(() => {
        envelopeCover.style.display = 'none';
      }, 850);
    });
  }

  /* =========================================================================
     8. LIVE COUNTDOWN & CALENDAR
     ========================================================================= */
  setText('countdown-label', countdown?.label || 'Segera diinformasikan');
  const targetDate = new Date(countdown?.targetISO || '2026-10-24T08:00:00+07:00').getTime();

  const daysEl = document.getElementById('countdown-days');
  const hoursEl = document.getElementById('countdown-hours');
  const minutesEl = document.getElementById('countdown-minutes');
  const secondsEl = document.getElementById('countdown-seconds');

  function updateCountdown() {
    const difference = targetDate - Date.now();
    if (Number.isNaN(difference) || difference <= 0) {
      if (daysEl) daysEl.textContent = '00';
      if (hoursEl) hoursEl.textContent = '00';
      if (minutesEl) minutesEl.textContent = '00';
      if (secondsEl) secondsEl.textContent = '00';
      return;
    }
    const days = Math.floor(difference / (1000 * 60 * 60 * 24));
    const hours = Math.floor((difference % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60));
    const minutes = Math.floor((difference % (1000 * 60 * 60)) / (1000 * 60));
    const seconds = Math.floor((difference % (1000 * 60)) / 1000);

    if (daysEl) daysEl.textContent = String(days).padStart(2, '0');
    if (hoursEl) hoursEl.textContent = String(hours).padStart(2, '0');
    if (minutesEl) minutesEl.textContent = String(minutes).padStart(2, '0');
    if (secondsEl) secondsEl.textContent = String(seconds).padStart(2, '0');
  }

  updateCountdown();
  setInterval(updateCountdown, 1000);

  function toUtcIcsStamp(ms) {
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return '20261024T010000Z';
    return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  }

  const startStamp = toUtcIcsStamp(targetDate);
  const endStamp = toUtcIcsStamp(targetDate + 6 * 60 * 60 * 1000);
  const calTitle = countdown?.calendarTitle || `Baralek Gadang: ${meta?.coupleShortName || 'Pernikahan'}`;
  const calLocation = countdown?.calendarLocation || maps?.address || '';
  const calDesc = `Akad Nikah & Baralek Gadang ${groom?.name || ''} & ${bride?.name || ''}.`;

  const btnGoogleCalendar = document.getElementById('btn-google-calendar');
  const btnDownloadIcs = document.getElementById('btn-download-ics');

  if (btnGoogleCalendar) {
    btnGoogleCalendar.href = `https://calendar.google.com/calendar/render?action=TEMPLATE&text=${encodeURIComponent(calTitle)}&dates=${startStamp}/${endStamp}&details=${encodeURIComponent(calDesc)}&location=${encodeURIComponent(calLocation)}`;
  }

  if (btnDownloadIcs) {
    btnDownloadIcs.addEventListener('click', () => {
      const icsContent = [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//ELInvite Minangkabau Wedding//ID',
        'CALSCALE:GREGORIAN',
        'METHOD:PUBLISH',
        'BEGIN:VEVENT',
        `UID:elinvite-${Date.now()}@invitation`,
        `DTSTAMP:${toUtcIcsStamp(Date.now())}`,
        `DTSTART:${startStamp}`,
        `DTEND:${endStamp}`,
        `SUMMARY:${calTitle}`,
        `DESCRIPTION:${calDesc}`,
        `LOCATION:${calLocation}`,
        'STATUS:CONFIRMED',
        'END:VEVENT',
        'END:VCALENDAR',
      ].join('\r\n');

      const blob = new Blob([icsContent], { type: 'text/calendar;charset=utf-8' });
      const link = document.createElement('a');
      link.href = window.URL.createObjectURL(blob);
      link.setAttribute('download', 'Undangan-Pernikahan-ELInvite.ics');
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      showToast('Pengingat kalender (.ics) berhasil diunduh!');
    });
  }

  /* =========================================================================
     9. TOAST & 1-TAP COPY TO CLIPBOARD
     ========================================================================= */
  const toastNotice = document.getElementById('toast-notice');
  const toastMessage = document.getElementById('toast-message');
  let toastTimer = null;

  function showToast(message) {
    if (!toastNotice || !toastMessage) return;
    toastMessage.textContent = message;
    toastNotice.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastNotice.classList.remove('show'), 3200);
  }

  document.addEventListener('click', async (e) => {
    const btn = e.target.closest('.copy-btn');
    if (!btn) return;
    const targetId = btn.getAttribute('data-target');
    const label = btn.getAttribute('data-label') || 'Teks';
    const targetElement = document.getElementById(targetId);
    if (!targetElement) return;

    const textToCopy = targetElement.textContent.trim();
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(textToCopy);
      } else {
        const textArea = document.createElement('textarea');
        textArea.value = textToCopy;
        textArea.style.position = 'fixed';
        textArea.style.left = '-9999px';
        document.body.appendChild(textArea);
        textArea.focus();
        textArea.select();
        document.execCommand('copy');
        document.body.removeChild(textArea);
      }
      showToast(`${label} berhasil disalin ke papan klip!`);
    } catch {
      showToast(`Gagal menyalin ${label}`);
    }
  });

  /* =========================================================================
     10. GUESTBOOK & RSVP (CLOUDFLARE D1 API + LOCALSTORAGE FALLBACK)
     ========================================================================= */
  const wishesStream = document.getElementById('wishes-stream');
  const rsvpForm = document.getElementById('rsvp-form');
  const btnRsvpWhatsapp = document.getElementById('btn-rsvp-whatsapp');
  const btnRsvpSubmit = document.getElementById('btn-rsvp-submit');

  const LOCAL_WISHES_KEY = 'wedding_wishes_minang_rizaldi_vini';
  const fallbackWishes = [
    {
      name: 'Keluarga Besar Suku Sikumbang',
      status: 'Hadir',
      created_at: new Date().toISOString(),
      message: 'Salamaik manjalani hiduik baru Rizaldi jo Vini Atika Putri. Sakinah mawaddah warahmah, rukun selalu sampai ka uban.',
    },
    {
      name: 'Keluarga Besar Suku Pinyangek',
      status: 'Hadir',
      created_at: new Date(Date.now() - 7200000).toISOString(),
      message: "Barakallahu lakuma wa baraka 'alaikuma wa jama'a bainakuma fii khoir! Semoga diberi kelancaran sampai hari bahagia dan menjadi keluarga yang diridhoi Allah SWT.",
    },
  ];

  function getLocalWishes() {
    try {
      const stored = localStorage.getItem(LOCAL_WISHES_KEY);
      if (stored) return JSON.parse(stored);
    } catch {}
    return fallbackWishes;
  }

  function saveLocalWishes(wishes) {
    try {
      localStorage.setItem(LOCAL_WISHES_KEY, JSON.stringify(wishes));
    } catch {}
  }

  let currentWishes = [];

  function renderWishes(wishes) {
    if (!wishesStream) return;
    currentWishes = wishes;
    if (!wishes.length) {
      wishesStream.innerHTML =
        '<div class="journal-card rounded-2xl p-8 text-center text-sm text-ink-muted">Belum ada ucapan. Jadilah yang pertama mengirimkan doa restu untuk kedua mempelai!</div>';
      return;
    }

    wishesStream.innerHTML = wishes
      .map((w) => {
        const isAttending = w.status === 'Hadir';
        const isPinned = Boolean(w.is_pinned);
        const badgeClass = isAttending
          ? 'bg-sage-light text-sage border-sage/30'
          : 'bg-alabaster-surface text-ink-muted border-bronze-border/50';
        const initial = (w.name || 'T').trim().charAt(0).toUpperCase();
        return `
          <div class="journal-card rounded-2xl p-5 sm:p-6 transition-all ${isPinned ? 'ring-1 ring-bronze/50' : ''}">
            <div class="flex items-center justify-between gap-3 mb-2.5">
              <div class="flex items-center gap-2.5">
                <div class="w-8 h-8 rounded-full bg-bronze/15 text-bronze-deep flex items-center justify-center font-serif text-sm font-semibold">
                  ${escapeHtml(initial)}
                </div>
                <div>
                  <div class="flex items-center gap-2 flex-wrap">
                    <p class="font-serif text-sm sm:text-base text-ink font-semibold tracking-wide leading-tight">${escapeHtml(w.name)}</p>
                    ${isPinned ? '<span class="text-[10px] font-sans uppercase tracking-wider px-2 py-0.5 rounded-full bg-bronze/15 text-bronze-deep font-medium">Disematkan</span>' : ''}
                  </div>
                  <span class="text-xs text-ink-muted">${escapeHtml(formatRelativeTime(w.created_at || w.time))}</span>
                </div>
              </div>
              <span class="text-xs font-sans px-2.5 py-0.5 rounded-full border ${badgeClass}">
                ${escapeHtml(w.status)}
              </span>
            </div>
            <p class="text-xs sm:text-sm text-ink-body leading-relaxed pl-10">
              ${escapeHtml(w.message)}
            </p>
          </div>
        `;
      })
      .join('');
  }

  async function loadWishes() {
    try {
      const res = await fetch('/api/wishes', { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        if (data.source === 'd1') {
          renderWishes(data.wishes || []);
          return;
        }
      }
    } catch {}
    renderWishes(getLocalWishes());
  }

  await loadWishes();

  if (rsvpForm) {
    rsvpForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = document.getElementById('rsvp-name').value.trim();
      const guests = document.getElementById('rsvp-guests').value;
      const statusInput = document.querySelector('input[name="rsvp-status"]:checked');
      const status = statusInput ? statusInput.value : 'Hadir';
      const message = document.getElementById('rsvp-message').value.trim();

      if (!name || !message) {
        showToast('Mohon lengkapi nama dan doa restu Anda.');
        return;
      }

      if (turnstileEnabled && !turnstileToken) {
        showToast('Mohon selesaikan verifikasi "Saya bukan robot" terlebih dahulu.');
        return;
      }

      if (btnRsvpSubmit) btnRsvpSubmit.disabled = true;
      let savedViaApi = false;
      let apiErrorMessage = '';

      try {
        const res = await fetch('/api/wishes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name,
            guests,
            status,
            message,
            guestCode: verifiedGuestCode || undefined,
            turnstileToken: turnstileToken || undefined,
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.wish) {
          // Keep pinned wishes at top when prepending new wish
          const pinned = currentWishes.filter((w) => w.is_pinned);
          const unpinned = currentWishes.filter((w) => !w.is_pinned);
          renderWishes([...pinned, data.wish, ...unpinned]);
          savedViaApi = true;
        } else if (res.status >= 400 && res.status < 500) {
          apiErrorMessage = data.error || 'Pengiriman ditolak oleh server.';
        }
      } catch {}

      if (window.turnstile && turnstileWidgetId !== null) {
        try {
          window.turnstile.reset(turnstileWidgetId);
        } catch {}
        turnstileToken = '';
      }

      if (apiErrorMessage) {
        if (btnRsvpSubmit) btnRsvpSubmit.disabled = false;
        showToast(apiErrorMessage);
        return;
      }

      if (!savedViaApi) {
        const localWish = {
          id: Date.now(),
          name,
          guests,
          status,
          message,
          created_at: new Date().toISOString(),
        };
        const updated = [localWish, ...getLocalWishes()];
        saveLocalWishes(updated);
        renderWishes(updated);
      }

      document.getElementById('rsvp-message').value = '';
      if (btnRsvpSubmit) btnRsvpSubmit.disabled = false;
      showToast('Terima kasih! Konfirmasi & doa restu Anda berhasil terkirim.');
    });
  }

  if (btnRsvpWhatsapp) {
    btnRsvpWhatsapp.addEventListener('click', () => {
      const waNumber = String(rsvp?.whatsappNumber || '').replace(/[^0-9]/g, '');
      if (!waNumber) {
        showToast('Nomor WhatsApp konfirmasi belum diatur.');
        return;
      }
      const name = document.getElementById('rsvp-name').value.trim() || 'Tamu Undangan';
      const guests = document.getElementById('rsvp-guests').value;
      const statusInput = document.querySelector('input[name="rsvp-status"]:checked');
      const status = statusInput ? statusInput.value : 'Hadir';
      const message = document.getElementById('rsvp-message').value.trim() || 'Semoga barakah dan bahagia selalu!';

      const waText = encodeURIComponent(
        `Halo ${groom?.name || ''} & ${bride?.name || ''}, saya *${name}* ingin mengonfirmasi kehadiran di acara Baralek Gadang pernikahan Anda:\n\n` +
          `• Status Kehadiran: *${status}*\n` +
          `• Jumlah Tamu: *${guests}*\n` +
          `• Doa & Ucapan: "${message}"\n\n` +
          `Terima kasih dan selamat berbahagia!`
      );
      window.open(`https://wa.me/${waNumber}?text=${waText}`, '_blank');
    });
  }

  /* =========================================================================
     11. INTERACTIVE PHOTO LIGHTBOX
     ========================================================================= */
  const lightboxModal = document.getElementById('lightbox-modal');
  const lightboxImg = document.getElementById('lightbox-img');
  const lightboxCaption = document.getElementById('lightbox-caption');
  const lightboxClose = document.getElementById('lightbox-close');
  const lightboxPrev = document.getElementById('lightbox-prev');
  const lightboxNext = document.getElementById('lightbox-next');

  let currentGalleryIndex = 0;

  function openLightbox(index) {
    if (!lightboxModal || !lightboxImg || !galleryData.length) return;
    currentGalleryIndex = index;
    lightboxImg.src = galleryData[index].src;
    if (lightboxCaption) lightboxCaption.textContent = galleryData[index].caption || '';
    lightboxModal.classList.add('active');
  }

  function closeLightbox() {
    if (lightboxModal) lightboxModal.classList.remove('active');
  }

  function nextLightbox() {
    if (!galleryData.length) return;
    openLightbox((currentGalleryIndex + 1) % galleryData.length);
  }

  function prevLightbox() {
    if (!galleryData.length) return;
    openLightbox((currentGalleryIndex - 1 + galleryData.length) % galleryData.length);
  }

  if (galleryGrid) {
    galleryGrid.addEventListener('click', (e) => {
      const item = e.target.closest('.gallery-item');
      if (!item) return;
      const idx = Number(item.getAttribute('data-index'));
      if (!Number.isNaN(idx)) openLightbox(idx);
    });
  }

  if (lightboxClose) lightboxClose.addEventListener('click', closeLightbox);
  if (lightboxNext) lightboxNext.addEventListener('click', nextLightbox);
  if (lightboxPrev) lightboxPrev.addEventListener('click', prevLightbox);
  if (lightboxModal) {
    lightboxModal.addEventListener('click', (e) => {
      if (e.target === lightboxModal) closeLightbox();
    });
  }

  document.addEventListener('keydown', (e) => {
    if (!lightboxModal || !lightboxModal.classList.contains('active')) return;
    if (e.key === 'Escape') closeLightbox();
    if (e.key === 'ArrowRight') nextLightbox();
    if (e.key === 'ArrowLeft') prevLightbox();
  });

  /* =========================================================================
     12. SCROLL SPY FOR BOTTOM DOCK NAVIGATION
     ========================================================================= */
  const navLinks = document.querySelectorAll('.nav-dock-link');
  const observedSections = document.querySelectorAll('header[id], section[id]');

  const observer = new IntersectionObserver(
    (entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          const id = entry.target.getAttribute('id');
          navLinks.forEach((link) => {
            if (link.getAttribute('href') === `#${id}`) {
              link.classList.remove('text-ink-muted');
              link.classList.add('text-bronze', 'font-medium');
            } else {
              link.classList.remove('text-bronze', 'font-medium');
              link.classList.add('text-ink-muted');
            }
          });
        }
      });
    },
    { root: null, rootMargin: '-30% 0px -40% 0px', threshold: 0 }
  );

  observedSections.forEach((section) => observer.observe(section));
});

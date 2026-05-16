/*
 * ScanVerse Android — in-WebView bridge.
 *
 * Injected by MainActivity into every page load (so it survives SPA
 * navigation across scanverse.online without us needing to hook into
 * the React router). The script is idempotent: if it sees a previous
 * marker on window it bails immediately.
 *
 * Responsibilities:
 *   1. Expose window.scanverse so the existing useDiscordPresence hook
 *      on the site fires (it gates on `window.scanverse?.isElectron`).
 *      We claim isElectron:true even though we're on Android — the
 *      hook only checks that flag, and the same setPresence(route,
 *      params) shape is what the desktop wrapper consumes too. This
 *      means zero site changes are needed for the APK to receive rich
 *      presence data.
 *   2. Translate (route, params) to a Discord gateway "activity" object
 *      (same logic as the desktop's routes.js, ported inline here).
 *   3. Maintain a WebSocket to wss://gateway.discord.gg with the user's
 *      account token and push PRESENCE_UPDATE on every setPresence call.
 *      Token lives in Capacitor Preferences (native SharedPreferences,
 *      not the WebView's localStorage) so the scanverse.online site can
 *      never read it.
 *   4. Inject a Discord-style title bar with a gear that opens an
 *      in-app settings overlay (token entry, RPC on/off, status).
 *
 * What lives where:
 *   This file              -> all JS logic (gateway, presence, overlay)
 *   MainActivity.kt        -> reads this file from assets and injects it
 *   capacitor.config.json  -> server.url points to scanverse.online
 *   @capacitor/preferences -> native key-value store for the token
 *
 * The whole thing runs inside a Chromium-based Android WebView, so
 * WebSocket, fetch, and all standard browser APIs work natively.
 */
(() => {
  'use strict';

  // ── Idempotency guard ────────────────────────────────────────────────
  // MainActivity injects on every onPageFinished, including in-SPA
  // history pushes that don't fully reload. Without this guard, every
  // navigation inside scanverse.online would spawn a new gateway socket
  // and the WebSocket count would explode.
  if (window.__sv_bridge_installed__) return;
  window.__sv_bridge_installed__ = true;

  // ── Constants ────────────────────────────────────────────────────────
  // Mirrors the desktop wrapper exactly so friends see consistent activity
  // regardless of which client a user is on. Asset key "scanverse_logo"
  // is already uploaded in the Discord Developer Portal under app 1500986…
  const DISCORD_APP_ID = '1500986435220541591';
  const FALLBACK_LARGE_KEY = 'scanverse_logo';
  const SITE_URL = 'https://www.scanverse.online';
  const DISCORD_INVITE_URL = 'https://discord.gg/scanverse';
  const GATEWAY_URL = 'wss://gateway.discord.gg/?v=10&encoding=json';
  const APP_VERSION = '0.1.2';
  // Discord REST endpoint that converts an external HTTP image URL into
  // a media-proxy asset hash we can reference in activity.assets.large_image
  // as "mp:<hash>". Without this, raw URLs in large_image are silently
  // dropped by Discord and we fall back to the application icon (the
  // "?" dice the user reported in v0.1.1). The desktop discord-rpc lib
  // does the same registration under the hood when given a URL.
  const EXTERNAL_ASSETS_API = `https://discord.com/api/v9/applications/${DISCORD_APP_ID}/external-assets`;
  // GitHub Releases feed — the in-app updater polls this once at boot
  // and proposes the user to download + install when a newer .apk asset
  // is available. Matches the APK release naming in the workflow:
  // ScanVerse-${version}.apk.
  const RELEASES_API = 'https://api.github.com/repos/ScanVerseFrance/ScanVerse-Android/releases/latest';
  const RELEASES_PAGE = 'https://github.com/ScanVerseFrance/ScanVerse-Android/releases/latest';

  // Map of frontend `sort` values to UI labels — kept in sync with the
  // desktop routes.js and the React filter component.
  const SORT_LABELS = {
    recent: 'Nouveautés',
    popular: 'Plus populaires',
    rating: 'Mieux notés',
    alpha: 'Ordre alphabétique',
    trending: 'Tendances',
  };

  // ── Helpers ──────────────────────────────────────────────────────────
  const log = (...a) => console.log('[sv-bridge]', ...a);
  const warn = (...a) => console.warn('[sv-bridge]', ...a);

  function truncate(str, max) {
    if (!str) return ' ';
    const s = String(str);
    if (s.length <= max) return s;
    return s.slice(0, max - 1) + '…';
  }

  function cleanChapterLabel(rawChapter, mangaId) {
    if (rawChapter == null) return '?';
    let s = String(rawChapter);
    if (/^\d+(?:\.\d+)?$/.test(s)) return s;
    if (mangaId && typeof mangaId === 'string' && s.startsWith(mangaId + '_')) {
      s = s.slice(mangaId.length + 1);
    }
    let m = s.match(/_T(\d+)$/i);
    if (m) return `Tome ${parseInt(m[1], 10)}`;
    m = s.match(/_INT(\d+)$/i);
    if (m) return `Intégrale ${parseInt(m[1], 10)}`;
    m = s.match(/_HS(\d+)$/i);
    if (m) return `Hors-série ${parseInt(m[1], 10)}`;
    m = s.match(/_(\d+(?:\.\d+)?)$/);
    if (m) return m[1];
    s = s.replace(/^s1_scans_+/i, '').replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
    return s || '?';
  }

  /**
   * Filter a raw image URL into something Discord's media proxy can fetch.
   *
   *   - reject LAN/loopback hosts (Discord servers can't reach 192.168/10/172.16+/localhost)
   *   - promote http://public → https://public (Discord proxy requires TLS)
   *   - prefix relative paths with SITE_URL
   *   - drop everything else
   *
   * Mirrors the desktop wrapper's sanitizeImage so manga covers / user
   * avatars survive the trip in both clients.
   */
  function sanitizeImage(url) {
    if (!url || typeof url !== 'string') return null;
    if (/^https?:\/\/(localhost|127\.0\.0\.1|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(url)) return null;
    if (url.startsWith('https://')) return url;
    if (url.startsWith('http://')) {
      const isPublic = !/^http:\/\/(localhost|127\.0\.0\.1|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(url);
      return isPublic ? url.replace(/^http:\/\//, 'https://') : null;
    }
    if (url.startsWith('/')) return SITE_URL + url;
    return null;
  }

  function buildMangaButtons(id) {
    if (!id || typeof id !== 'string') return defaultButtons();
    try {
      const url = `${SITE_URL}/manga/${encodeURIComponent(id)}`;
      new URL(url);
      return [
        { label: "Voir l'œuvre", url },
        { label: 'Rejoindre le Discord', url: DISCORD_INVITE_URL },
      ];
    } catch {
      return defaultButtons();
    }
  }

  function defaultButtons() {
    return [
      { label: 'Ouvrir ScanVerse', url: SITE_URL },
      { label: 'Rejoindre le Discord', url: DISCORD_INVITE_URL },
    ];
  }

  // ── Route → presence payload ─────────────────────────────────────────
  // Port of the desktop routes.js → getPresenceForRoute. Same wording
  // and structure so a mobile user shows up identically to a desktop one.
  function buildPresence(route, params = {}) {
    const base = {
      largeImageKey: FALLBACK_LARGE_KEY,
      largeImageText: 'ScanVerse',
      buttons: defaultButtons(),
    };

    switch (route) {
      case 'home':
        return { ...base, details: "Sur l'accueil", state: 'Parcourt la bibliothèque' };

      case 'catalogue': {
        const typeLabel = params.type === 'comics' ? 'Comics' : 'Mangas';
        let stateText;
        if (params.q && params.q.trim()) {
          stateText = `Recherche : ${truncate(params.q.trim(), 64)}`;
        } else if (Array.isArray(params.genres) && params.genres.length > 0) {
          const top = params.genres.slice(0, 2).join(', ');
          const more = params.genres.length > 2 ? ` +${params.genres.length - 2}` : '';
          stateText = `${truncate(top, 60)}${more}`;
        } else if (params.sort) {
          stateText = SORT_LABELS[params.sort] || `Tri : ${params.sort}`;
        } else {
          stateText = typeLabel;
        }
        const detailsText = params.q || (params.genres && params.genres.length > 0) || params.sort
          ? `Filtre ${typeLabel.toLowerCase()}`
          : 'Parcourt le catalogue';
        return { ...base, details: detailsText, state: stateText };
      }

      case 'manga': {
        const cover = sanitizeImage(params.cover);
        const title = params.title || 'une œuvre';
        return {
          ...base,
          _sessionKey: `manga:${params.id || 'unknown'}`,
          details: `Consulte ${truncate(title, 96)}`,
          state: truncate(params.author || params.year || 'Choisit un chapitre', 96),
          largeImageKey: cover || FALLBACK_LARGE_KEY,
          largeImageText: truncate(params.title || 'ScanVerse', 96),
          buttons: buildMangaButtons(params.id),
        };
      }

      case 'reader': {
        const cover = sanitizeImage(params.cover);
        const title = params.title || 'une œuvre';
        const chapter = cleanChapterLabel(params.chapter, params.id);
        const isVolumeLabel = /^(Tome|Intégrale|Hors-série)\s/.test(chapter);
        const chapterLine = isVolumeLabel ? chapter : `Chapitre ${chapter}`;
        const pageInfo =
          Number.isFinite(params.currentPage) && Number.isFinite(params.totalPages) && params.totalPages > 0
            ? ` · page ${params.currentPage}/${params.totalPages}`
            : '';
        if (params.idle) {
          return {
            ...base,
            _sessionKey: `reader:${params.id || 'unknown'}`,
            details: `💤 Inactif sur ${truncate(title, 95)}`,
            state: truncate(`${chapterLine}${pageInfo}`, 128),
            largeImageKey: cover || FALLBACK_LARGE_KEY,
            largeImageText: truncate(params.title || 'ScanVerse', 96),
            buttons: buildMangaButtons(params.id),
          };
        }
        return {
          ...base,
          _sessionKey: `reader:${params.id || 'unknown'}`,
          details: `Lit ${truncate(title, 96)}`,
          state: truncate(`${chapterLine}${pageInfo}`, 128),
          largeImageKey: cover || FALLBACK_LARGE_KEY,
          largeImageText: truncate(params.title || 'ScanVerse', 96),
          buttons: buildMangaButtons(params.id),
        };
      }

      case 'profile': {
        const avatar = sanitizeImage(params.avatar);
        const handle = params.username ? `@${truncate(params.username, 30)}` : 'Page profil';
        return {
          ...base,
          details: params.isOwn ? 'Sur son profil' : 'Regarde un profil',
          state: handle,
          largeImageKey: avatar || FALLBACK_LARGE_KEY,
          largeImageText: params.username ? `@${truncate(params.username, 96)}` : 'ScanVerse',
        };
      }

      case 'friends':           return { ...base, details: 'Gère ses amis', state: "Liste d'amis" };
      case 'wrapped':           return { ...base, details: 'Regarde son Wrapped', state: `Année ${params.year || new Date().getFullYear()}` };
      case 'admin':             return { ...base, details: 'Espace admin', state: 'Tableau de bord' };
      case 'login':             return { ...base, details: 'Se connecte', state: 'Authentification' };
      case 'register':          return { ...base, details: 'Crée un compte', state: 'Inscription' };
      case 'settings':          return { ...base, details: 'Personnalise son profil', state: 'Réglages du compte' };
      case 'settings-blocked':  return { ...base, details: 'Gère ses blocages', state: 'Liste des comptes bloqués' };
      case 'settings-privacy':  return { ...base, details: 'Règle sa confidentialité', state: 'Visibilité du profil' };
      case 'settings-appearance': return { ...base, details: 'Personnalise son thème', state: 'Apparence du profil' };
      case 'settings-music':    return { ...base, details: 'Choisit sa musique', state: 'Musique du profil' };
      case 'settings-reader':   return { ...base, details: 'Règle son lecteur', state: 'Préférences de lecture' };
      case 'universe':          return { ...base, details: 'Explore un univers', state: 'Saga / multivers' };
      case 'suggestions':       return { ...base, details: 'Lit les suggestions', state: 'Idées de la communauté' };
      case 'premium':           return { ...base, details: 'Découvre Premium', state: 'Offre payante' };
      case 'about':             return { ...base, details: 'À propos de ScanVerse', state: 'Présentation du projet' };
      case 'contact':           return { ...base, details: 'Page contact', state: 'Nous écrire' };
      case 'privacy':           return { ...base, details: 'Politique de confidentialité', state: 'Mentions légales' };
      case 'terms':             return { ...base, details: "Conditions d'utilisation", state: 'Mentions légales' };
      case 'changelog':         return { ...base, details: 'Lit les notes de version', state: 'Historique des updates' };

      case 'messages': {
        // Same privacy guarantee as desktop: never leak the handle of
        // who you're DMing — Discord broadcasts your activity to every
        // friend, including the ones you're not talking to.
        const onThread = !!params.handle;
        return {
          ...base,
          details: onThread ? 'Discussion privée' : 'Dans la messagerie',
          state: onThread ? 'En conversation' : 'Boîte de réception',
        };
      }

      case 'notfound':          return { ...base, details: "S'est perdu", state: 'Page introuvable' };
      default:                  return { ...base, details: 'Sur ScanVerse', state: 'En exploration' };
    }
  }

  // ── Translate desktop payload shape → gateway activity object ────────
  // Buttons are split into a label array on `buttons` and a URL array on
  // `metadata.button_urls`, images live under `assets.large_image`, and the
  // activity has a `type` (0 = Playing). If largeImageKey is an HTTPS URL,
  // it must be pre-registered via the external-assets endpoint and
  // referenced as `mp:<hash>` — done by the caller before passing in
  // (since this function is sync).
  function presenceToActivity(presence, sessionStart) {
    if (!presence) return null;
    const activity = {
      name: 'ScanVerse',
      type: 0,
      application_id: DISCORD_APP_ID,
      details: presence.details || undefined,
      state: presence.state || undefined,
      timestamps: sessionStart ? { start: sessionStart } : undefined,
      assets: {
        large_image: presence.largeImageKey || FALLBACK_LARGE_KEY,
        large_text: presence.largeImageText || 'ScanVerse',
      },
    };
    if (Array.isArray(presence.buttons) && presence.buttons.length > 0) {
      const valid = presence.buttons.filter(b => b && b.label && b.url);
      if (valid.length > 0) {
        activity.buttons = valid.slice(0, 2).map(b => b.label);
        activity.metadata = { button_urls: valid.slice(0, 2).map(b => b.url) };
      }
    }
    return activity;
  }

  // ── Discord gateway client ───────────────────────────────────────────
  class DiscordGateway {
    constructor() {
      this.ws = null;
      this.token = null;
      this.seq = null;
      this.sessionId = null;
      this.heartbeatTimer = null;
      this.lastActivity = null;
      this.sessionKey = null;
      this.sessionStart = null;
      this.reconnectTimer = null;
      this.statusListeners = new Set();
      this.status = 'idle'; // idle | connecting | connected | invalid | error
      // External asset cache: HTTPS URL → "mp:<hash>" key. Populated by
      // resolveExternalAsset() the first time a given URL is needed and
      // re-used for every subsequent setActivity that references the
      // same cover (every page turn, every chapter change on the same
      // manga, etc.). Bounded to ~500 entries to keep memory in check.
      this._externalCache = new Map();
      this._externalPending = new Map();
      // Pause/resume: while the Activity is in onStop (user switched away
      // from ScanVerse), we explicitly drop the activity then close the
      // socket so Discord clears the presence within a few seconds rather
      // than waiting for the ~45 s gateway timeout. State is preserved so
      // the resume path can re-emit without bothering the user.
      this._paused = false;
      this._pausedToken = null;
      this._pausedActivity = null;
      this._pausedSessionKey = null;
      this._pausedSessionStart = null;
    }

    onStatus(cb) { this.statusListeners.add(cb); return () => this.statusListeners.delete(cb); }

    setStatus(s, extra = null) {
      if (this.status === s) return;
      this.status = s;
      log('status →', s, extra || '');
      for (const cb of this.statusListeners) { try { cb(s, extra); } catch {} }
    }

    setToken(token) {
      // Cycling the token requires a clean reconnect — Discord rejects
      // attempts to re-identify on an established session with a
      // different account.
      this.disconnect();
      this.token = token || null;
      if (this.token) this.connect();
    }

    connect() {
      if (!this.token) { this.setStatus('idle'); return; }
      if (this.ws && this.ws.readyState <= 1) return; // already opening/open
      this.setStatus('connecting');
      try {
        this.ws = new WebSocket(GATEWAY_URL);
      } catch (e) {
        warn('ws ctor failed', e);
        this.setStatus('error', String(e?.message || e));
        this.scheduleReconnect(5000);
        return;
      }
      this.ws.onopen = () => log('ws open');
      this.ws.onmessage = (ev) => {
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        this.handleMessage(msg);
      };
      this.ws.onerror = (ev) => warn('ws error', ev);
      this.ws.onclose = (ev) => {
        log('ws closed', ev.code, ev.reason);
        const wasInvalid = (ev.code === 4004); // authentication failed
        this.cleanupSession();
        if (wasInvalid) {
          this.setStatus('invalid', 'Token refusé par Discord (4004)');
          return; // don't auto-reconnect on invalid token
        }
        this.setStatus('connecting');
        this.scheduleReconnect(2500 + Math.random() * 2500);
      };
    }

    scheduleReconnect(delay) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = setTimeout(() => this.connect(), delay);
    }

    handleMessage(msg) {
      const { op, d, s, t } = msg;
      if (typeof s === 'number') this.seq = s;
      switch (op) {
        case 10: { // HELLO
          this.startHeartbeat(d.heartbeat_interval);
          this.identify();
          break;
        }
        case 11: /* HEARTBEAT_ACK */ break;
        case 0: { // DISPATCH
          if (t === 'READY') {
            this.sessionId = d.session_id;
            this.setStatus('connected', d.user?.username || null);
            // Push the cached activity (if any) right after READY — the
            // identify presence already carried it, but re-emitting on
            // READY catches the case where setActivity was called between
            // identify and READY.
            if (this.lastActivity) this.sendPresenceUpdate(this.lastActivity);
          }
          break;
        }
        case 7: { // RECONNECT — server is asking us to reconnect
          log('server requested reconnect');
          this.ws?.close(4000);
          break;
        }
        case 9: { // INVALID_SESSION
          warn('invalid session');
          this.ws?.close(4000);
          break;
        }
      }
    }

    startHeartbeat(interval) {
      clearInterval(this.heartbeatTimer);
      // Spec says jitter the first heartbeat across the interval to
      // avoid thundering herd reconnects from many clients at once.
      const first = Math.random() * interval;
      setTimeout(() => {
        this.sendHeartbeat();
        this.heartbeatTimer = setInterval(() => this.sendHeartbeat(), interval);
      }, first);
    }

    sendHeartbeat() {
      this.send({ op: 1, d: this.seq });
    }

    identify() {
      // Mimic the Discord Android client's identify properties — using
      // suspiciously bot-like properties (Node.js / electron stuff) is
      // the easiest way to get flagged. These match what Discord Android
      // actually sends on a fresh login.
      this.send({
        op: 2,
        d: {
          token: this.token,
          capabilities: 16381,
          properties: {
            os: 'Android',
            browser: 'Discord Android',
            device: 'Android',
            system_locale: 'fr-FR',
            client_version: '212.18 - Beta',
            release_channel: 'betaRelease',
            device_vendor_id: 'unknown',
            browser_user_agent: '',
            browser_version: '',
            os_version: '34',
            client_build_number: 257398,
            client_event_source: null,
          },
          presence: {
            status: 'online',
            activities: this.lastActivity ? [this.lastActivity] : [],
            afk: false,
            since: 0,
          },
        },
      });
    }

    setActivity(activity) {
      this.lastActivity = activity;
      // While paused we still remember the activity (so resume can re-push
      // it) but we don't write it to the socket — it's closed.
      if (this._paused) return;
      if (this.ws?.readyState === WebSocket.OPEN && this.sessionId) {
        this.sendPresenceUpdate(activity);
      }
    }

    sendPresenceUpdate(activity) {
      this.send({
        op: 3,
        d: {
          status: 'online',
          activities: activity ? [activity] : [],
          afk: false,
          since: 0,
        },
      });
    }

    clearActivity() {
      this.lastActivity = null;
      if (this.ws?.readyState === WebSocket.OPEN && this.sessionId) {
        this.sendPresenceUpdate(null);
      }
    }

    /**
     * Translate the desktop-shaped (route, params) into a gateway activity.
     * Handles the session-key timer logic — the timestamp keeps running
     * across chapter changes on the same manga, same as the desktop wrapper.
     *
     * If largeImageKey is an HTTPS URL (manga cover, profile avatar) we
     * pre-register it via Discord's external-assets endpoint and rewrite
     * the key to the `mp:<hash>` form the gateway accepts. This is what
     * makes covers actually show up on Discord instead of falling back to
     * the "?" application icon — raw URLs in activity payloads are
     * silently dropped by the gateway.
     */
    async setPresenceFromRoute(route, params) {
      const presence = buildPresence(route, params);
      if (!presence) return;
      const newKey = presence._sessionKey || `${presence.details}|${presence.state}`;
      if (newKey !== this.sessionKey) {
        this.sessionKey = newKey;
        this.sessionStart = Date.now();
      }
      // Resolve the cover URL → mp: hash if needed. We push the activity
      // *with the fallback logo* first so something shows up immediately,
      // then patch it once the registration completes — covers are an
      // enhancement, never a hard requirement for the activity to fire.
      const rawKey = presence.largeImageKey;
      if (rawKey && /^https?:\/\//i.test(rawKey)) {
        // Push the immediate version with fallback
        const immediate = { ...presence, largeImageKey: FALLBACK_LARGE_KEY };
        const activity0 = presenceToActivity(immediate, this.sessionStart);
        this.setActivity(activity0);
        // Resolve asynchronously and patch
        const mpKey = await this.resolveExternalAsset(rawKey);
        if (mpKey && this.sessionKey === newKey) {
          const patched = { ...presence, largeImageKey: mpKey };
          const activity1 = presenceToActivity(patched, this.sessionStart);
          this.setActivity(activity1);
        }
        return;
      }
      const activity = presenceToActivity(presence, this.sessionStart);
      this.setActivity(activity);
    }

    /**
     * Convert an HTTPS image URL into a `mp:<hash>` asset key usable in
     * activity.assets.large_image. Discord's external-assets endpoint
     * requires the user's account token (the same self-bot token we
     * already hold) and returns a path scoped to our Discord App. The
     * mapping is stable, so we cache it for the lifetime of the page.
     */
    async resolveExternalAsset(url) {
      if (this._externalCache.has(url)) return this._externalCache.get(url);
      if (this._externalPending.has(url)) return this._externalPending.get(url);
      if (!this.token) return null;
      const p = (async () => {
        try {
          const res = await fetch(EXTERNAL_ASSETS_API, {
            method: 'POST',
            headers: {
              'Authorization': this.token,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ urls: [url] }),
          });
          if (!res.ok) {
            warn('external-assets HTTP', res.status, 'for', url);
            return null;
          }
          const data = await res.json();
          const path = Array.isArray(data) && data[0]?.external_asset_path;
          if (!path) return null;
          const key = 'mp:' + path;
          // Bound the cache so a heavy catalogue session doesn't leak.
          if (this._externalCache.size >= 500) {
            const firstKey = this._externalCache.keys().next().value;
            this._externalCache.delete(firstKey);
          }
          this._externalCache.set(url, key);
          return key;
        } catch (e) {
          warn('external-assets failed', e);
          return null;
        } finally {
          this._externalPending.delete(url);
        }
      })();
      this._externalPending.set(url, p);
      return p;
    }

    /**
     * Called by MainActivity.onStop — the user has navigated away from
     * ScanVerse (home button, recent apps, screen off long enough to put
     * the activity offstage). We push an empty-activities op 3 so Discord
     * clears the presence client-side immediately, then close the socket
     * to stop heartbeating and save battery. State is saved on `this._paused*`
     * so resume() can restore the same session timer.
     */
    async pause() {
      if (this._paused) return;
      this._paused = true;
      this._pausedToken = this.token;
      this._pausedActivity = this.lastActivity;
      this._pausedSessionKey = this.sessionKey;
      this._pausedSessionStart = this.sessionStart;
      if (this.ws?.readyState === WebSocket.OPEN && this.sessionId) {
        this.sendPresenceUpdate(null);
        await new Promise(r => setTimeout(r, 200));
      }
      this.cleanupSession();
      if (this.ws) {
        try { this.ws.close(1000); } catch {}
        this.ws = null;
      }
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      this.setStatus('idle');
    }

    /** MainActivity.onStart — user is back in ScanVerse, reconnect. */
    resume() {
      if (!this._paused) return;
      this._paused = false;
      if (!this._pausedToken) return;
      this.token = this._pausedToken;
      this.lastActivity = this._pausedActivity;
      this.sessionKey = this._pausedSessionKey;
      this.sessionStart = this._pausedSessionStart;
      this._pausedToken = null;
      this._pausedActivity = null;
      this._pausedSessionKey = null;
      this._pausedSessionStart = null;
      this.connect();
    }

    send(payload) {
      if (this.ws?.readyState === WebSocket.OPEN) {
        try { this.ws.send(JSON.stringify(payload)); }
        catch (e) { warn('send failed', e); }
      }
    }

    cleanupSession() {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
      this.sessionId = null;
      this.seq = null;
    }

    disconnect() {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      this.cleanupSession();
      if (this.ws) {
        try { this.ws.close(1000); } catch {}
        this.ws = null;
      }
      this.token = null;
      this.lastActivity = null;
      this.sessionKey = null;
      this.sessionStart = null;
      this.setStatus('idle');
    }
  }

  const gateway = new DiscordGateway();

  // ── Storage bridge ───────────────────────────────────────────────────
  // window.SVPrefs is added via addJavascriptInterface in MainActivity —
  // it talks directly to Android SharedPreferences ("scanverse" file).
  // We use this rather than the Capacitor Preferences plugin because
  // Capacitor doesn't auto-inject its plugin JS when `server.url` is
  // remote (it would require loading capacitor.js from the bundled
  // www/ on top of the live site, which is an annoying extra step).
  //
  // If SVPrefs isn't available (e.g. running the bridge in a regular
  // browser for testing), fall back to localStorage. This is per-origin,
  // so the dev loop on a desktop browser still works.
  const Prefs = {
    get(key) {
      if (window.SVPrefs?.getString) {
        const v = window.SVPrefs.getString(key);
        return v === null || v === '' ? null : v;
      }
      return localStorage.getItem(key);
    },
    set(key, value) {
      if (window.SVPrefs?.setString) return window.SVPrefs.setString(key, value);
      localStorage.setItem(key, value);
    },
    remove(key) {
      if (window.SVPrefs?.remove) return window.SVPrefs.remove(key);
      localStorage.removeItem(key);
    },
  };

  const PREF_TOKEN = 'sv_discord_token';
  const PREF_RPC_ENABLED = 'sv_rpc_enabled';

  // ── window.scanverse shim ────────────────────────────────────────────
  // isElectron is intentionally true here: the site's useDiscordPresence
  // hook gates on that flag. Setting it true means zero changes are
  // needed on scanverse.online for the APK to receive presence data.
  // `platform: 'android'` lets the site optionally adapt UI later
  // without breaking the gate.
  Object.defineProperty(window, 'scanverse', {
    value: Object.freeze({
      isElectron: true,
      platform: 'android',
      version: APP_VERSION,
      setPresence(route, params = {}) {
        if (typeof route !== 'string') return;
        if (!rpcEnabled) return;
        // setPresenceFromRoute is now async (external-assets registration)
        // — fire and forget; errors are logged internally.
        gateway.setPresenceFromRoute(route, params || {}).catch(e => warn('setPresence error', e));
      },
      clearPresence() {
        gateway.clearActivity();
      },
      setRpcEnabled(enabled) {
        applyRpcEnabled(!!enabled, /*persist*/ true);
      },
    }),
    writable: false,
    configurable: false,
  });

  // Lifecycle hooks called by MainActivity from onStop/onStart so the
  // gateway doesn't keep heartbeating in the background. Exposed on
  // window so the native code can dispatch via evaluateJavascript.
  window.__sv_pause = () => gateway.pause();
  window.__sv_resume = () => gateway.resume();

  // ── RPC enable/disable toggle ────────────────────────────────────────
  let rpcEnabled = true;

  function applyRpcEnabled(next, persist) {
    rpcEnabled = !!next;
    if (persist) Prefs.set(PREF_RPC_ENABLED, rpcEnabled ? '1' : '0');
    if (!rpcEnabled) gateway.clearActivity();
    statusRefresh();
  }

  // ── Boot sequence ────────────────────────────────────────────────────
  // Synchronous now that Prefs goes through addJavascriptInterface —
  // we get the token + RPC toggle state as soon as the bridge runs.
  const enabledRaw = Prefs.get(PREF_RPC_ENABLED);
  rpcEnabled = enabledRaw !== '0';
  const token = Prefs.get(PREF_TOKEN);
  if (token) gateway.setToken(token);

  // ── Floating gear + settings overlay ─────────────────────────────────
  // The previous build painted a full-width title bar above the site —
  // user feedback: it ate vertical space and hurt reader readability.
  // We replaced it with a single ~36px gear icon pinned to the top-right
  // of the viewport. The gear sits over the page content (z-index max)
  // but stays out of the way: semi-transparent until tapped, and small
  // enough that the site's own navbar can still be reached underneath.
  //
  // A tiny status dot is layered on the gear so the user still sees at
  // a glance whether Discord RPC is connected (green) / connecting
  // (orange) / failed (red) — without needing to open settings.
  function injectChrome() {
    if (document.getElementById('sv-fab')) return;
    const style = document.createElement('style');
    style.textContent = `
      /* Don't reserve any vertical space — the FAB is floating. */

      #sv-fab {
        position: fixed;
        top: calc(env(safe-area-inset-top, 0px) + 10px);
        right: calc(env(safe-area-inset-right, 0px) + 12px);
        width: 36px; height: 36px;
        z-index: 2147483647;
        display: flex; align-items: center; justify-content: center;
        border-radius: 50%;
        background: rgba(10, 10, 15, 0.72);
        backdrop-filter: blur(10px);
        -webkit-backdrop-filter: blur(10px);
        border: 1px solid rgba(255, 255, 255, 0.08);
        color: #c4b5fd;
        opacity: 0.55;
        transition: opacity 0.16s, background 0.16s, transform 0.08s;
        user-select: none; -webkit-user-select: none;
        cursor: pointer;
      }
      #sv-fab:active { transform: scale(0.92); opacity: 1; }
      #sv-fab.attention { opacity: 0.95; box-shadow: 0 0 14px rgba(168,85,247,0.45); }
      @media (hover: hover) { #sv-fab:hover { opacity: 1; } }

      /* The status dot is a small colored disc layered in the
         bottom-right corner of the gear. Idle = invisible. */
      #sv-fab .fab-dot {
        position: absolute; right: -2px; bottom: -2px;
        width: 10px; height: 10px; border-radius: 50%;
        background: transparent;
        border: 2px solid #0a0a0f;
        box-shadow: 0 0 6px transparent;
        transition: background 0.2s, box-shadow 0.2s;
      }
      #sv-fab .fab-dot.connected { background: #22c55e; box-shadow: 0 0 6px rgba(34,197,94,0.6); }
      #sv-fab .fab-dot.connecting { background: #f59e0b; box-shadow: 0 0 6px rgba(245,158,11,0.6); }
      #sv-fab .fab-dot.invalid, #sv-fab .fab-dot.error { background: #ef4444; box-shadow: 0 0 6px rgba(239,68,68,0.6); }
      /* Update-available cue — pulse the dot violet. */
      #sv-fab .fab-dot.update { background: #a855f7; box-shadow: 0 0 8px rgba(168,85,247,0.7); animation: sv-pulse 1.6s ease-in-out infinite; }

      @keyframes sv-pulse {
        0%, 100% { box-shadow: 0 0 6px rgba(168,85,247,0.4); }
        50%      { box-shadow: 0 0 12px rgba(168,85,247,0.9); }
      }

      #sv-modal-backdrop {
        position: fixed; inset: 0;
        background: rgba(0,0,0,0.6);
        z-index: 2147483646;
        display: none;
        animation: sv-fade 180ms ease-out;
      }
      #sv-modal-backdrop.open { display: flex; align-items: center; justify-content: center; }

      #sv-modal {
        width: min(420px, calc(100vw - 32px));
        max-height: 85vh; overflow-y: auto;
        background: #111118;
        border: 1px solid rgba(255,255,255,0.08);
        border-radius: 16px;
        padding: 22px 22px 18px;
        color: #f0f0f5;
        font-family: 'Syne', system-ui, -apple-system, 'Roboto', sans-serif;
        box-shadow: 0 24px 80px rgba(0,0,0,0.6);
      }
      #sv-modal h2 { margin: 0 0 4px; font-size: 18px; font-weight: 800; letter-spacing: -0.4px; }
      #sv-modal .sub { color: #9090a8; font-size: 12.5px; line-height: 1.5; margin-bottom: 18px; }

      #sv-modal label.row {
        display: block; margin-bottom: 14px;
      }
      #sv-modal label.row .label-text {
        display: block; font-size: 12px; font-weight: 700;
        color: #c4b5fd; text-transform: uppercase; letter-spacing: 0.06em;
        margin-bottom: 6px;
      }
      #sv-modal input[type="password"], #sv-modal input[type="text"] {
        width: 100%; box-sizing: border-box;
        background: #0a0a0f; border: 1px solid rgba(255,255,255,0.12);
        border-radius: 9px; padding: 11px 13px;
        color: #f0f0f5; font-size: 13px;
        font-family: 'JetBrains Mono', ui-monospace, monospace;
        outline: none;
        transition: border-color 0.15s, background 0.15s;
      }
      #sv-modal input:focus { border-color: #a855f7; background: #15151c; }
      #sv-modal .help { font-size: 11.5px; color: #5a5a72; margin-top: 6px; line-height: 1.5; }
      #sv-modal .help a { color: #a855f7; text-decoration: underline; }

      #sv-modal .toggle-row {
        display: flex; align-items: center; justify-content: space-between;
        gap: 12px; padding: 12px 0;
        border-top: 1px solid rgba(255,255,255,0.06);
      }
      #sv-modal .toggle-row .toggle-label { font-size: 13px; font-weight: 600; }
      #sv-modal .toggle-row .toggle-desc { font-size: 11.5px; color: #5a5a72; margin-top: 2px; }
      #sv-modal .toggle {
        position: relative; width: 42px; height: 24px;
        background: #1c1c25; border-radius: 999px;
        border: 1px solid rgba(255,255,255,0.1);
        flex-shrink: 0; transition: background 0.15s;
      }
      #sv-modal .toggle::after {
        content: ''; position: absolute; top: 2px; left: 2px;
        width: 18px; height: 18px; border-radius: 50%;
        background: #9090a8; transition: transform 0.18s, background 0.15s;
      }
      #sv-modal .toggle.on { background: #a855f7; }
      #sv-modal .toggle.on::after { transform: translateX(18px); background: #fff; }

      #sv-modal .status-line {
        display: flex; align-items: center; gap: 8px;
        font-size: 12px; color: #9090a8;
        background: #0a0a0f; padding: 10px 12px; border-radius: 9px;
        border: 1px solid rgba(255,255,255,0.06);
        margin: 6px 0 16px;
      }
      #sv-modal .status-line .dot {
        width: 8px; height: 8px; border-radius: 50%; background: #5a5a72;
      }
      #sv-modal .status-line .dot.connected { background: #22c55e; }
      #sv-modal .status-line .dot.connecting { background: #f59e0b; }
      #sv-modal .status-line .dot.invalid, #sv-modal .status-line .dot.error { background: #ef4444; }

      #sv-modal .actions {
        display: flex; gap: 8px; justify-content: flex-end;
        padding-top: 14px; border-top: 1px solid rgba(255,255,255,0.06);
      }
      #sv-modal button {
        padding: 10px 16px; border-radius: 9px; border: none;
        font-family: inherit; font-weight: 700; font-size: 13px;
        cursor: pointer; transition: transform 0.08s, background 0.15s;
      }
      #sv-modal button:active { transform: scale(0.97); }
      #sv-modal button.primary { background: linear-gradient(135deg,#a855f7 0%,#7c3aed 100%); color: #fff; box-shadow: 0 0 14px rgba(168,85,247,0.32); }
      #sv-modal button.ghost { background: #18181f; color: #9090a8; border: 1px solid rgba(255,255,255,0.08); }
      #sv-modal button.danger { background: rgba(239,68,68,0.15); color: #ef4444; border: 1px solid rgba(239,68,68,0.3); }

      #sv-modal .update-banner {
        background: linear-gradient(135deg, rgba(168,85,247,0.18) 0%, rgba(124,58,237,0.12) 100%);
        border: 1px solid rgba(168,85,247,0.32);
        border-radius: 10px;
        padding: 12px 14px;
        margin-bottom: 14px;
        display: flex; align-items: center; justify-content: space-between;
        gap: 10px;
      }
      #sv-modal .update-banner .uv-text { font-size: 12.5px; color: #f0f0f5; }
      #sv-modal .update-banner .uv-text strong { color: #c4b5fd; }
      #sv-modal .update-banner button {
        padding: 7px 12px; font-size: 12px;
        background: #a855f7; color: #fff; border: none;
        border-radius: 7px; font-weight: 700;
      }

      #sv-modal .progress {
        height: 6px; background: rgba(255,255,255,0.06);
        border-radius: 3px; overflow: hidden; margin: 8px 0 4px;
      }
      #sv-modal .progress .bar {
        height: 100%; width: 0%;
        background: linear-gradient(90deg, #a855f7 0%, #f59e0b 100%);
        transition: width 0.18s ease;
      }
      #sv-modal .progress-text {
        font-family: 'JetBrains Mono', ui-monospace, monospace;
        font-size: 11px; color: #9090a8;
      }

      @keyframes sv-fade { from { opacity: 0; } to { opacity: 1; } }
    `;
    document.head.appendChild(style);

    // The single floating gear button — no full-width title bar.
    const fab = document.createElement('button');
    fab.id = 'sv-fab';
    fab.setAttribute('aria-label', 'Réglages ScanVerse');
    fab.innerHTML = `
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <circle cx="12" cy="12" r="3"/>
        <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/>
      </svg>
      <span class="fab-dot" id="sv-fab-dot"></span>
    `;
    document.body.appendChild(fab);

    const backdrop = document.createElement('div');
    backdrop.id = 'sv-modal-backdrop';
    backdrop.innerHTML = `
      <div id="sv-modal" role="dialog" aria-modal="true">
        <h2>Réglages ScanVerse</h2>
        <p class="sub">Configure ton compte Discord pour afficher ce que tu lis en activité Rich Presence.</p>

        <div id="sv-update-banner" class="update-banner" style="display:none">
          <div class="uv-text">
            <strong id="sv-update-banner-title">Mise à jour disponible</strong>
            <div id="sv-update-banner-sub" style="margin-top:2px;color:#9090a8;font-size:11.5px"></div>
            <div class="progress" id="sv-update-progress-wrap" style="display:none"><div class="bar" id="sv-update-progress-bar"></div></div>
            <div class="progress-text" id="sv-update-progress-text" style="display:none"></div>
          </div>
          <button id="sv-update-btn">Installer</button>
        </div>

        <div class="status-line">
          <span class="dot" id="sv-modal-status-dot"></span>
          <span id="sv-modal-status-text">Aucun token configuré</span>
        </div>

        <p class="sub" style="margin-bottom:14px;">
          Pour configurer ton token Discord, va dans
          <a href="/settings/privacy" id="sv-goto-privacy" style="color:#a855f7;text-decoration:underline;font-weight:600">Réglages · Confidentialité</a>.
        </p>

        <div class="toggle-row">
          <div>
            <div class="toggle-label">Activer Rich Presence</div>
            <div class="toggle-desc">Pousse l'activité sur Discord pendant que tu lis.</div>
          </div>
          <div class="toggle" id="sv-rpc-toggle" role="switch" tabindex="0" aria-label="Activer Rich Presence"></div>
        </div>

        <div class="actions">
          <button class="danger" id="sv-disconnect-btn">Déconnecter</button>
          <button class="ghost" id="sv-close-btn">Fermer</button>
        </div>

        <p class="muted small" style="text-align:center;color:#5a5a72;font-size:10.5px;margin-top:12px;letter-spacing:0.05em">ScanVerse Android · v${APP_VERSION}</p>
      </div>
    `;
    document.body.appendChild(backdrop);

    document.getElementById('sv-fab').addEventListener('click', openModal);
    backdrop.addEventListener('click', (e) => { if (e.target === backdrop) closeModal(); });
    document.getElementById('sv-close-btn').addEventListener('click', closeModal);
    document.getElementById('sv-disconnect-btn').addEventListener('click', onDisconnect);
    document.getElementById('sv-update-btn').addEventListener('click', onTriggerUpdate);
    // Link to the privacy page closes the modal so the user actually
    // sees the redirect happen — without this the modal blocks the view.
    document.getElementById('sv-goto-privacy')?.addEventListener('click', closeModal);

    const toggleEl = document.getElementById('sv-rpc-toggle');
    toggleEl.addEventListener('click', () => applyRpcEnabled(!rpcEnabled, true));
  }

  function openModal() {
    document.getElementById('sv-modal-backdrop').classList.add('open');
    statusRefresh();
  }

  function closeModal() {
    document.getElementById('sv-modal-backdrop').classList.remove('open');
  }

  function saveTokenAndConnect(raw) {
    const clean = (raw || '').trim();
    if (!clean) return;
    Prefs.set(PREF_TOKEN, clean);
    gateway.setToken(clean);
    statusRefresh();
    updatePrivacySectionStatus();
  }

  function onDisconnect() {
    Prefs.remove(PREF_TOKEN);
    gateway.disconnect();
    statusRefresh();
    updatePrivacySectionStatus();
  }

  function statusRefresh() {
    const dotFab = document.getElementById('sv-fab-dot');
    const dotModal = document.getElementById('sv-modal-status-dot');
    const txt = document.getElementById('sv-modal-status-text');
    const toggleEl = document.getElementById('sv-rpc-toggle');
    if (toggleEl) toggleEl.classList.toggle('on', rpcEnabled);
    if (!dotFab || !dotModal || !txt) return;
    // Update-available has priority over gateway status on the FAB dot —
    // it's the more action-required signal of the two.
    const cls = updateInfo ? 'update' : gateway.status;
    [dotFab, dotModal].forEach(el => {
      el.classList.remove('connected', 'connecting', 'invalid', 'error', 'update');
      el.classList.add(cls);
    });
    const statusText = {
      idle: gateway.token ? 'Hors ligne' : 'Aucun token configuré',
      connecting: 'Connexion à Discord…',
      connected: 'Connecté à Discord',
      invalid: 'Token refusé — vérifie et réessaye',
      error: 'Erreur de connexion',
    }[gateway.status] || 'Inconnu';
    txt.textContent = rpcEnabled ? statusText : 'RPC désactivé';
  }

  gateway.onStatus(() => statusRefresh());

  // ── In-app updater ───────────────────────────────────────────────────
  // Polls the public GitHub Releases API at boot. If a newer .apk is
  // available, we surface a banner inside the settings modal and pulse
  // the FAB dot violet so the user notices.
  //
  // When the user taps "Installer", we hand the asset URL + filename to
  // window.SVUpdater (a native Java interface in MainActivity). SVUpdater
  // downloads the APK into the app's cache dir, surfaces progress events
  // back via window.dispatchEvent('sv:update-progress'), and finally
  // fires the system PackageInstaller Intent — Android shows its
  // standard "Install this update?" prompt and replaces the app in place
  // (same signing key required, which our CI keystore guarantees).
  let updateInfo = null;
  let updateState = 'idle'; // idle | downloading | done | error

  function isVersionNewer(latest, current) {
    const [la = 0, lb = 0, lc = 0] = String(latest).split('.').map(n => parseInt(n, 10) || 0);
    const [ca = 0, cb = 0, cc = 0] = String(current).split('.').map(n => parseInt(n, 10) || 0);
    if (la !== ca) return la > ca;
    if (lb !== cb) return lb > cb;
    return lc > cc;
  }

  async function checkForUpdate() {
    try {
      const r = await fetch(RELEASES_API, { headers: { 'Accept': 'application/vnd.github+json' } });
      if (!r.ok) return;
      const release = await r.json();
      if (!release?.tag_name || release.draft || release.prerelease) return;
      const latest = String(release.tag_name).replace(/^v/i, '');
      if (!isVersionNewer(latest, APP_VERSION)) return;
      const asset = (release.assets || []).find(a => /\.apk$/i.test(a.name || ''));
      if (!asset) return;
      updateInfo = {
        latest,
        url: asset.browser_download_url,
        name: asset.name,
        size: asset.size,
      };
      log('update available →', latest, asset.name);
      renderUpdateBanner();
      statusRefresh();
    } catch (e) {
      warn('update check failed', e);
    }
  }

  function renderUpdateBanner() {
    const banner = document.getElementById('sv-update-banner');
    if (!banner) return;
    if (!updateInfo) { banner.style.display = 'none'; return; }
    banner.style.display = 'flex';
    document.getElementById('sv-update-banner-title').textContent =
      `Mise à jour ${updateInfo.latest} disponible`;
    document.getElementById('sv-update-banner-sub').textContent =
      `Tu es sur v${APP_VERSION} · ${fmtBytes(updateInfo.size)}`;
    const btn = document.getElementById('sv-update-btn');
    if (updateState === 'downloading') {
      btn.textContent = '…';
      btn.disabled = true;
    } else if (updateState === 'done') {
      btn.textContent = 'Installer';
      btn.disabled = false;
    } else {
      btn.textContent = 'Installer';
      btn.disabled = false;
    }
    // Also pulse the FAB so the user sees there's something to look at
    // even before they open settings.
    document.getElementById('sv-fab')?.classList.toggle('attention', !!updateInfo);
  }

  function fmtBytes(n) {
    if (!n || n < 0) return '0 Mo';
    const mb = n / (1024 * 1024);
    return `${mb.toFixed(1).replace('.', ',')} Mo`;
  }

  function onTriggerUpdate() {
    if (!updateInfo) return;
    if (!window.SVUpdater?.downloadAndInstall) {
      // Browser dev fallback — just open the release page in a new tab.
      window.open(RELEASES_PAGE, '_blank', 'noopener');
      return;
    }
    updateState = 'downloading';
    document.getElementById('sv-update-progress-wrap').style.display = 'block';
    document.getElementById('sv-update-progress-text').style.display = 'block';
    document.getElementById('sv-update-progress-text').textContent = 'Téléchargement…';
    renderUpdateBanner();
    try {
      window.SVUpdater.downloadAndInstall(updateInfo.url, updateInfo.name);
    } catch (e) {
      warn('SVUpdater call failed', e);
      updateState = 'error';
      renderUpdateBanner();
    }
  }

  // Native side calls back via these events (the JavaScriptInterface can
  // post results onto the WebView with evaluateJavascript that dispatches
  // a CustomEvent — done in MainActivity).
  window.addEventListener('sv:update-progress', (ev) => {
    const { downloaded, total } = ev.detail || {};
    const bar = document.getElementById('sv-update-progress-bar');
    const txt = document.getElementById('sv-update-progress-text');
    if (!bar || !txt) return;
    const pct = total > 0 ? Math.min(100, Math.round((downloaded / total) * 100)) : 0;
    bar.style.width = pct + '%';
    txt.textContent = `${fmtBytes(downloaded)} / ${fmtBytes(total)} — ${pct}%`;
  });
  window.addEventListener('sv:update-installing', () => {
    updateState = 'done';
    const txt = document.getElementById('sv-update-progress-text');
    if (txt) txt.textContent = 'Ouverture du programme d\'installation…';
    renderUpdateBanner();
  });
  window.addEventListener('sv:update-failed', (ev) => {
    updateState = 'error';
    const txt = document.getElementById('sv-update-progress-text');
    if (txt) txt.textContent = ev.detail?.message || 'Échec du téléchargement';
    renderUpdateBanner();
  });

  // ── Privacy page injection (token entry) ─────────────────────────────
  // The token used to live in the floating settings modal. User feedback:
  // it doesn't belong there, the privacy page is the obvious place.
  //
  // We can't modify scanverse.online from this side — but we *can* watch
  // for SPA navigations to /settings/privacy and inject a section into
  // the page DOM. The injected section uses Tailwind classes that match
  // the site's existing visual language so it looks native. It lives
  // inside the page wrapper (<div class="max-w-2xl mx-auto ...">) so it
  // gets the same column width as the rest of the privacy controls.
  let lastSeenPath = null;
  function pollPrivacyInjection() {
    const path = location.pathname;
    if (path !== lastSeenPath) {
      lastSeenPath = path;
      // Path changed — drop any previous injection so a fresh one mounts
      // when the page re-renders.
      document.getElementById('sv-privacy-section')?.remove();
    }
    if (path !== '/settings/privacy') return;
    if (document.getElementById('sv-privacy-section')) return;
    // Wait for the privacy page wrapper to be mounted by React.
    const h1 = [...document.querySelectorAll('h1')].find(h => /Confidentialit/i.test(h.textContent || ''));
    const wrap = h1?.parentElement;
    if (!wrap) return;
    injectPrivacySection(wrap);
  }
  setInterval(pollPrivacyInjection, 500);

  function injectPrivacySection(wrap) {
    const section = document.createElement('div');
    section.id = 'sv-privacy-section';
    section.className = 'mt-10 pt-6 border-t border-white/10';
    // Inline styles where Tailwind doesn't help (custom violet borders /
    // glow / inputs). Everything else rides the site's existing
    // Tailwind+CSS-var theme.
    section.innerHTML = `
      <div class="mb-3 mt-6">
        <h3 class="text-sm font-bold mb-1 uppercase tracking-widest" style="color:#c4b5fd">Rich Presence Discord</h3>
        <p class="text-xs" style="color:#9090a8">Spécifique à l'app ScanVerse Android — pas synchronisé sur ton compte.</p>
      </div>

      <div class="flex flex-col gap-3">
        <div style="background:#111118;border:1px solid rgba(255,255,255,0.08);border-radius:12px;padding:14px 16px;">
          <div style="display:flex;align-items:center;gap:10px;margin-bottom:10px;">
            <span class="sv-status-dot" id="sv-priv-dot" style="width:10px;height:10px;border-radius:50%;background:#5a5a72;flex-shrink:0;"></span>
            <span id="sv-priv-status" style="font-size:13px;font-weight:600;color:#f0f0f5;">Aucun token configuré</span>
          </div>
          <p style="font-size:12px;color:#9090a8;line-height:1.55;margin-bottom:10px;">
            Pousse ton activité ScanVerse sur Discord (ce que tu lis, sur quel chapitre, etc.) — comme la version desktop.
          </p>

          <label style="display:block;font-size:11px;font-weight:700;color:#c4b5fd;text-transform:uppercase;letter-spacing:0.06em;margin-bottom:6px;">Token Discord</label>
          <input type="password" id="sv-priv-token" placeholder="Colle ton token ici"
            autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false"
            style="width:100%;box-sizing:border-box;background:#0a0a0f;border:1px solid rgba(255,255,255,0.12);border-radius:9px;padding:11px 13px;color:#f0f0f5;font-size:13px;font-family:'JetBrains Mono',ui-monospace,monospace;outline:none;" />

          <div style="display:flex;gap:8px;margin-top:10px;">
            <button id="sv-priv-save" style="flex:1;padding:10px 14px;border-radius:9px;border:none;background:linear-gradient(135deg,#a855f7 0%,#7c3aed 100%);color:#fff;font-weight:700;font-size:13px;box-shadow:0 0 14px rgba(168,85,247,0.32);">Enregistrer</button>
            <button id="sv-priv-clear" style="padding:10px 14px;border-radius:9px;border:1px solid rgba(239,68,68,0.3);background:rgba(239,68,68,0.12);color:#ef4444;font-weight:700;font-size:13px;">Effacer</button>
          </div>

          <details style="margin-top:14px;">
            <summary style="font-size:12px;color:#9090a8;cursor:pointer;font-weight:600;">Comment trouver mon token Discord&nbsp;?</summary>
            <ol style="margin:8px 0 0;padding-left:18px;font-size:11.5px;color:#5a5a72;line-height:1.7;">
              <li>Ouvre <code style="background:#0a0a0f;padding:1px 5px;border-radius:3px;color:#c4b5fd;">discord.com/app</code> dans un navigateur desktop.</li>
              <li>Appuie sur <code style="background:#0a0a0f;padding:1px 5px;border-radius:3px;color:#c4b5fd;">F12</code> pour ouvrir les DevTools.</li>
              <li>Onglet <strong>Console</strong> → colle ce code et appuie sur Entrée&nbsp;:</li>
            </ol>
            <pre style="background:#0a0a0f;border:1px solid rgba(255,255,255,0.08);border-radius:8px;padding:10px 12px;font-size:10.5px;color:#c4b5fd;overflow-x:auto;margin:6px 0 0;font-family:'JetBrains Mono',ui-monospace,monospace;line-height:1.45;">window.webpackChunkdiscord_app.push([[Math.random()],{},e=&gt;{m=[];for(let c in e.c)e.c[c]?.exports?.default?.getToken&amp;&amp;m.push(e.c[c].exports.default.getToken());console.log(m[0])}])</pre>
            <p style="font-size:11.5px;color:#5a5a72;margin-top:8px;line-height:1.6;">
              Copie la chaîne affichée (sans les guillemets) et colle-la ci-dessus.
            </p>
          </details>

          <div style="margin-top:14px;padding:10px 12px;background:rgba(239,68,68,0.08);border:1px solid rgba(239,68,68,0.2);border-radius:8px;">
            <p style="font-size:11px;color:#ef4444;font-weight:600;margin-bottom:4px;">⚠️ Avertissement</p>
            <p style="font-size:11px;color:#9090a8;line-height:1.55;">
              Le token donne <strong style="color:#f0f0f5">accès complet</strong> à ton compte Discord. Il est stocké uniquement sur ce téléphone et n'est envoyé qu'à <code style="background:#0a0a0f;padding:1px 4px;border-radius:3px;">gateway.discord.gg</code>.
              <br>Le self-bot est <strong style="color:#f0f0f5">interdit par les ToS Discord</strong> — usage à tes risques.
            </p>
          </div>
        </div>
      </div>
    `;
    wrap.appendChild(section);

    const saveBtn = section.querySelector('#sv-priv-save');
    const clearBtn = section.querySelector('#sv-priv-clear');
    const input = section.querySelector('#sv-priv-token');
    saveBtn.addEventListener('click', () => {
      saveTokenAndConnect(input.value);
      input.value = ''; // never keep the token visible after entry
    });
    clearBtn.addEventListener('click', onDisconnect);

    updatePrivacySectionStatus();
  }

  function updatePrivacySectionStatus() {
    const dot = document.getElementById('sv-priv-dot');
    const txt = document.getElementById('sv-priv-status');
    if (!dot || !txt) return;
    const colors = {
      idle: gateway.token ? '#5a5a72' : '#5a5a72',
      connecting: '#f59e0b',
      connected: '#22c55e',
      invalid: '#ef4444',
      error: '#ef4444',
    };
    dot.style.background = colors[gateway.status] || '#5a5a72';
    dot.style.boxShadow = gateway.status === 'connected'
      ? '0 0 8px rgba(34,197,94,0.5)' : 'none';
    const labels = {
      idle: gateway.token ? 'Hors ligne' : 'Aucun token configuré',
      connecting: 'Connexion à Discord…',
      connected: 'Connecté à Discord',
      invalid: 'Token refusé — vérifie et réessaye',
      error: 'Erreur de connexion',
    };
    txt.textContent = rpcEnabled ? (labels[gateway.status] || 'Inconnu') : 'RPC désactivé';
  }

  // Refresh the privacy-section status pill whenever the gateway state
  // changes (so going Connecting → Connected updates without the user
  // having to leave & re-enter the page).
  gateway.onStatus(() => updatePrivacySectionStatus());

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => { injectChrome(); checkForUpdate(); });
  } else {
    injectChrome();
    checkForUpdate();
  }

  log('bridge installed, version', APP_VERSION);
})();

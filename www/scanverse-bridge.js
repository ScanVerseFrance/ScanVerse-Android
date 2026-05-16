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
  const APP_VERSION = '0.1.0';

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
        const title = params.title || 'une œuvre';
        return {
          ...base,
          _sessionKey: `manga:${params.id || 'unknown'}`,
          details: `Consulte ${truncate(title, 96)}`,
          state: truncate(params.author || params.year || 'Choisit un chapitre', 96),
          largeImageText: truncate(params.title || 'ScanVerse', 96),
          buttons: buildMangaButtons(params.id),
        };
      }

      case 'reader': {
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
            largeImageText: truncate(params.title || 'ScanVerse', 96),
            buttons: buildMangaButtons(params.id),
          };
        }
        return {
          ...base,
          _sessionKey: `reader:${params.id || 'unknown'}`,
          details: `Lit ${truncate(title, 96)}`,
          state: truncate(`${chapterLine}${pageInfo}`, 128),
          largeImageText: truncate(params.title || 'ScanVerse', 96),
          buttons: buildMangaButtons(params.id),
        };
      }

      case 'profile': {
        const handle = params.username ? `@${truncate(params.username, 30)}` : 'Page profil';
        return {
          ...base,
          details: params.isOwn ? 'Sur son profil' : 'Regarde un profil',
          state: handle,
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
  // The desktop's discord-rpc lib accepts a flat object with camelCase
  // keys. The gateway expects a different schema — buttons are split
  // into a label array on `buttons` and a URL array on `metadata.button_urls`,
  // images live under `assets.large_image`, and the activity has a `type`
  // (0 = Playing, 2 = Listening, 3 = Watching).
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
     */
    setPresenceFromRoute(route, params) {
      const presence = buildPresence(route, params);
      if (!presence) return;
      const newKey = presence._sessionKey || `${presence.details}|${presence.state}`;
      if (newKey !== this.sessionKey) {
        this.sessionKey = newKey;
        this.sessionStart = Date.now();
      }
      const activity = presenceToActivity(presence, this.sessionStart);
      this.setActivity(activity);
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
        gateway.setPresenceFromRoute(route, params || {});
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

  // ── Title bar + settings overlay ─────────────────────────────────────
  // Both are injected into every scanverse.online page. The bar matches
  // the desktop wrapper's visual style (Syne 800 logo on the left, gear
  // on the right that opens the settings modal). Drag region doesn't
  // apply on Android — the bar is just a 38 px slab the user can tap.
  const TITLE_BAR_HEIGHT = 38;

  function injectChrome() {
    if (document.getElementById('sv-titlebar')) return;
    const style = document.createElement('style');
    style.textContent = `
      :root { --sv-titlebar-height: ${TITLE_BAR_HEIGHT}px; }
      body { padding-top: ${TITLE_BAR_HEIGHT}px !important; }

      #sv-titlebar {
        position: fixed; top: 0; left: 0; right: 0;
        height: ${TITLE_BAR_HEIGHT}px;
        z-index: 2147483647;
        display: flex; align-items: center; gap: 10px;
        padding: 0 14px;
        background: #0a0a0f;
        border-bottom: 1px solid rgba(255,255,255,0.06);
        font-family: 'Syne', system-ui, -apple-system, 'Roboto', sans-serif;
        color: #f0f0f5;
        user-select: none; -webkit-user-select: none;
        padding-top: env(safe-area-inset-top);
        height: calc(${TITLE_BAR_HEIGHT}px + env(safe-area-inset-top));
      }
      #sv-titlebar .logo { font-weight: 800; font-size: 14px; letter-spacing: -0.3px; flex-shrink: 0; }
      #sv-titlebar .logo .accent { color: #a855f7; }
      #sv-titlebar .divider { width: 1px; height: 16px; background: rgba(255,255,255,0.1); flex-shrink: 0; }
      #sv-titlebar .ctx {
        flex: 1; min-width: 0;
        font-size: 12px; font-weight: 500; color: #9090a8;
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }
      #sv-titlebar .status-dot {
        width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0;
        background: #5a5a72; box-shadow: 0 0 6px transparent;
        transition: background 0.2s, box-shadow 0.2s;
      }
      #sv-titlebar .status-dot.connected { background: #22c55e; box-shadow: 0 0 8px rgba(34,197,94,0.5); }
      #sv-titlebar .status-dot.connecting { background: #f59e0b; box-shadow: 0 0 8px rgba(245,158,11,0.5); }
      #sv-titlebar .status-dot.invalid { background: #ef4444; box-shadow: 0 0 8px rgba(239,68,68,0.5); }
      #sv-titlebar .status-dot.error { background: #ef4444; box-shadow: 0 0 8px rgba(239,68,68,0.5); }
      #sv-titlebar .gear {
        width: 30px; height: 30px;
        display: flex; align-items: center; justify-content: center;
        border-radius: 8px;
        color: #9090a8;
        background: transparent;
        border: 1px solid rgba(255,255,255,0.06);
        transition: background 0.12s, color 0.12s;
        flex-shrink: 0;
      }
      #sv-titlebar .gear:active { background: rgba(168,85,247,0.16); color: #a855f7; }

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

      @keyframes sv-fade { from { opacity: 0; } to { opacity: 1; } }
    `;
    document.head.appendChild(style);

    const bar = document.createElement('div');
    bar.id = 'sv-titlebar';
    bar.innerHTML = `
      <span class="logo">Scan<span class="accent">Verse</span></span>
      <span class="divider"></span>
      <span class="ctx" id="sv-tb-ctx">ScanVerse</span>
      <span class="status-dot" id="sv-tb-status" title="Discord RPC"></span>
      <button class="gear" id="sv-tb-gear" aria-label="Réglages">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="12" cy="12" r="3"/>
          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/>
        </svg>
      </button>
    `;
    document.body.appendChild(bar);

    const backdrop = document.createElement('div');
    backdrop.id = 'sv-modal-backdrop';
    backdrop.innerHTML = `
      <div id="sv-modal" role="dialog" aria-modal="true">
        <h2>Réglages ScanVerse</h2>
        <p class="sub">Configure ton compte Discord pour afficher ce que tu lis en activité Rich Presence.</p>

        <div class="status-line">
          <span class="dot" id="sv-modal-status-dot"></span>
          <span id="sv-modal-status-text">Aucun token configuré</span>
        </div>

        <label class="row">
          <span class="label-text">Token Discord</span>
          <input type="password" id="sv-token-input" placeholder="Colle ton token ici" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" />
          <p class="help">
            ⚠️ Le token donne accès complet à ton compte. Il est stocké uniquement sur ce téléphone (jamais envoyé ailleurs).
            <br>Pour le récupérer : Discord Web → F12 → Application → Local Storage → cherche <code>token</code>.
            <br>Discord interdit officiellement les self-bots — usage à tes risques.
          </p>
        </label>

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
          <button class="primary" id="sv-save-btn">Enregistrer</button>
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);

    // Wire up the bar & modal
    document.getElementById('sv-tb-gear').addEventListener('click', openModal);
    backdrop.addEventListener('click', (e) => { if (e.target === backdrop) closeModal(); });
    document.getElementById('sv-close-btn').addEventListener('click', closeModal);
    document.getElementById('sv-disconnect-btn').addEventListener('click', onDisconnect);
    document.getElementById('sv-save-btn').addEventListener('click', onSaveToken);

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

  function onSaveToken() {
    const input = document.getElementById('sv-token-input');
    const raw = (input?.value || '').trim();
    if (!raw) return;
    Prefs.set(PREF_TOKEN, raw);
    gateway.setToken(raw);
    input.value = ''; // never display the token after entry
    statusRefresh();
  }

  function onDisconnect() {
    Prefs.remove(PREF_TOKEN);
    gateway.disconnect();
    statusRefresh();
  }

  function statusRefresh() {
    const dotBar = document.getElementById('sv-tb-status');
    const dotModal = document.getElementById('sv-modal-status-dot');
    const txt = document.getElementById('sv-modal-status-text');
    const toggleEl = document.getElementById('sv-rpc-toggle');
    if (toggleEl) toggleEl.classList.toggle('on', rpcEnabled);
    if (!dotBar || !dotModal || !txt) return;
    [dotBar, dotModal].forEach(el => {
      el.classList.remove('connected', 'connecting', 'invalid', 'error');
      el.classList.add(gateway.status);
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

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', injectChrome);
  } else {
    injectChrome();
  }

  log('bridge installed, version', APP_VERSION);
})();

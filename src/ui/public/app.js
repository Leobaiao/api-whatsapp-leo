/* ==========================================================================
   WhatsApp Gateway — Shared UI Helpers (/ui/app.js)
   Tema claro/escuro, Admin-Token unificado, topbar única e alertas de throttle.
   ========================================================================== */
(function () {
  const THEME_KEY = 'wa_ui_theme';
  const TOKEN_KEY = 'wa_admin_token';
  const LEGACY_LOCAL_KEY = 'wa_gateway_admin_token';
  const LEGACY_LAB_SESSION_KEY = 'lab_admin_token';

  function getPreferredTheme() {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === 'light' || saved === 'dark') return saved;
    if (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches) {
      return 'light';
    }
    return 'dark';
  }

  function applyTheme(theme) {
    const next = theme === 'light' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    const btn = document.getElementById('uiThemeToggle');
    if (btn) {
      btn.textContent = next === 'light' ? '🌙' : '☀️';
      btn.title = next === 'light' ? 'Mudar para tema escuro' : 'Mudar para tema claro';
      btn.setAttribute('aria-label', btn.title);
    }
    return next;
  }

  function initTheme() {
    return applyTheme(getPreferredTheme());
  }

  function toggleTheme() {
    const current = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
    const next = current === 'light' ? 'dark' : 'light';
    localStorage.setItem(THEME_KEY, next);
    return applyTheme(next);
  }

  function getAdminToken() {
    const sess = sessionStorage.getItem(TOKEN_KEY);
    if (sess) return sess;
    const loc = localStorage.getItem(TOKEN_KEY);
    if (loc) return loc;

    // Migração suave das chaves antigas
    const legacyLocal = localStorage.getItem(LEGACY_LOCAL_KEY);
    if (legacyLocal) {
      localStorage.setItem(TOKEN_KEY, legacyLocal);
      return legacyLocal;
    }
    const legacyLab = sessionStorage.getItem(LEGACY_LAB_SESSION_KEY);
    if (legacyLab) {
      sessionStorage.setItem(TOKEN_KEY, legacyLab);
      return legacyLab;
    }
    return '';
  }

  function isRemembered() {
    return Boolean(localStorage.getItem(TOKEN_KEY));
  }

  function setAdminToken(token, remember) {
    const trimmed = String(token || '').trim();
    sessionStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(TOKEN_KEY);
    if (!trimmed) return;
    if (remember) {
      localStorage.setItem(TOKEN_KEY, trimmed);
    } else {
      sessionStorage.setItem(TOKEN_KEY, trimmed);
    }
  }

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  let toastTimer = null;
  function showToast(msg, isErr) {
    let el = document.getElementById('uiToast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'uiToast';
      el.className = 'toast';
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.className = 'toast show' + (isErr ? ' err' : '');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.className = 'toast';
    }, 3000);
  }

  function setAuthStatus(state, message) {
    const pill = document.getElementById('uiAuthPill');
    const banner = document.getElementById('uiAuthBanner');
    if (pill) {
      pill.className = 'auth-pill' + (state === 'ok' ? ' ok' : state === 'invalid' ? ' invalid' : '');
      pill.textContent =
        state === 'ok'
          ? 'Conectado'
          : state === 'invalid'
            ? 'Token inválido'
            : 'Não conectado';
    }
    if (banner) {
      if (state === 'invalid') {
        banner.style.display = 'flex';
        banner.textContent =
          message ||
          'Admin-Token inválido ou ausente (HTTP 401). Informe o token correto deste ambiente e clique em Conectar.';
      } else {
        banner.style.display = 'none';
      }
    }
  }

  function mountTopbar(opts) {
    const container = document.getElementById(opts.containerId || 'topbarMount');
    if (!container) return;

    const currentToken = getAdminToken();
    const remembered = isRemembered();
    const theme = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';

    const navItem = (page, href, label) =>
      `<a class="nav-link${opts.activePage === page ? ' active' : ''}" href="${href}">${label}</a>`;

    container.innerHTML = `
      <header class="topbar">
        <div class="topbar-row">
          <div class="topbar-brand">
            <h1>${esc(opts.title)}</h1>
            <div class="muted" id="uiTopbarSubtitle">${opts.subtitleHtml || esc(opts.subtitle || '')}</div>
          </div>
          <nav class="topbar-nav" aria-label="Navegação principal">
            ${navItem('lab', '/lab', 'Lab')}
            ${navItem('campaigns', '/campaigns', 'Campanhas')}
            ${navItem('docs', '/docs', 'Docs')}
            ${navItem('roteiro', '/lab/altdesk-tests', 'Roteiro')}
            <button type="button" id="uiThemeToggle" class="secondary icon-btn" title="Alternar tema">
              ${theme === 'light' ? '🌙' : '☀️'}
            </button>
          </nav>
        </div>
        <div class="auth-controls">
          <span id="uiAuthPill" class="auth-pill">${currentToken ? 'Aguardando' : 'Não conectado'}</span>
          <input id="uiAdminToken" type="password" autocomplete="off" placeholder="Admin-Token deste ambiente" value="${esc(currentToken)}" />
          <label class="remember-label" title="Salva o token no localStorage deste navegador">
            <input id="uiRememberToken" type="checkbox" ${remembered ? 'checked' : ''} />
            <span>Lembrar</span>
          </label>
          <button type="button" id="uiConnectBtn">Conectar</button>
        </div>
        <div id="uiAuthBanner" class="alert-banner danger" style="display:none; margin-top:0;"></div>
      </header>
    `;

    const themeBtn = document.getElementById('uiThemeToggle');
    const tokenInput = document.getElementById('uiAdminToken');
    const rememberInput = document.getElementById('uiRememberToken');
    const connectBtn = document.getElementById('uiConnectBtn');

    themeBtn.addEventListener('click', toggleTheme);

    const handleConnect = () => {
      const tok = tokenInput.value.trim();
      setAdminToken(tok, rememberInput.checked);
      if (!tok) {
        setAuthStatus('idle');
        return;
      }
      if (typeof opts.onConnect === 'function') {
        opts.onConnect(tok);
      }
    };

    connectBtn.addEventListener('click', handleConnect);
    tokenInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') handleConnect();
    });
  }

  async function apiFetch(path, opts) {
    const options = opts || {};
    const token = getAdminToken();
    const headers = Object.assign(
      { 'Content-Type': 'application/json' },
      token ? { 'Admin-Token': token } : {},
      options.headers || {}
    );
    const res = await fetch(path, Object.assign({}, options, { headers }));
    if (res.status === 401) {
      setAuthStatus('invalid');
    } else if (res.ok) {
      setAuthStatus('ok');
    }
    return res;
  }

  const LIMIT_LABELS = {
    perMinute: 'por minuto',
    perHour: 'por hora',
    perDay: 'por dia',
    newChatsPerDay: 'novos contatos/dia',
  };

  function formatThrottleNotice(info) {
    if (!info) return null;
    const { throttle, instanceStatus, instanceLastError, campaignLastError, warmupFactor } = info;

    if (instanceStatus && instanceStatus !== 'CONNECTED') {
      const detail = instanceLastError ? ` — ${instanceLastError}` : '';
      const cls = instanceStatus === 'PAUSED' || instanceStatus === 'BANNED' || instanceStatus === 'LOGGED_OUT' ? 'danger' : 'warn';
      return {
        level: cls,
        text: `Instância em ${instanceStatus}${detail}. Reconecte ou retome a instância para continuar o envio.`,
      };
    }

    if (throttle && throttle.limitName) {
      const limitLabel = LIMIT_LABELS[throttle.limitName] || throttle.limitName;
      const pct = Math.round((Number(throttle.warmupFactor) || warmupFactor || 1) * 100);
      const warmupTxt = pct < 100 ? ` · aquecimento ${pct}%` : '';
      const countTxt = throttle.cap ? ` (${throttle.current ?? 0}/${throttle.cap}${warmupTxt})` : '';
      let resumeTxt = '';
      if (throttle.resumeAt) {
        const dt = new Date(throttle.resumeAt);
        if (!Number.isNaN(dt.getTime())) {
          resumeTxt = ` — retoma às ${dt.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}`;
        }
      }
      return {
        level: 'warn',
        text: `⏳ Fila aguardando limite ${throttle.limitName} (${limitLabel})${countTxt}${resumeTxt}.`,
      };
    }

    if (campaignLastError) {
      return { level: 'warn', text: campaignLastError };
    }

    return null;
  }

  initTheme();

  window.GatewayUI = {
    initTheme,
    toggleTheme,
    getAdminToken,
    isRemembered,
    setAdminToken,
    setAuthStatus,
    mountTopbar,
    apiFetch,
    showToast,
    esc,
    formatThrottleNotice,
  };
})();

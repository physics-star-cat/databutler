/*
 * databutler.dev page measurement. Two separate things, both described on /privacy:
 *
 * 1. A cookieless beacon (POST /api/beacon): page path, referring host, and whether a real input event
 *    happened. No cookie, no storage, no identifier. It runs for every browser that runs scripts.
 * 2. Google Analytics 4, only after the visitor presses "Allow" (remembered in localStorage), and
 *    never when the browser sends Global Privacy Control or Do Not Track. GA4 sets cookies.
 *
 * Running JavaScript does not prove a person: headless browsers do it too.
 */
(function () {
  if (window.__dbA) return; // never run twice on one page: no duplicate page views
  window.__dbA = 1;
  var GA = 'G-H34VHWQJHD', KEY = 'db-analytics', d = document, n = navigator, path = location.pathname, on = false;

  function store(v) { try { if (v === undefined) return localStorage.getItem(KEY); localStorage.setItem(KEY, v); } catch (e) { return null; } }
  function refHost() { try { var h = new URL(d.referrer).hostname; return h === location.hostname ? '' : h; } catch (e) { return ''; } }
  function beacon(e) {
    try {
      var b = JSON.stringify({ e: e, p: path.slice(0, 120), r: refHost(), wd: n.webdriver === true });
      if (n.sendBeacon) n.sendBeacon('/api/beacon', new Blob([b], { type: 'application/json' }));
      else fetch('/api/beacon', { method: 'POST', body: b, keepalive: true, headers: { 'Content-Type': 'application/json' } });
    } catch (e2) { /* measurement never breaks the page */ }
  }

  // What kind of page this is, for GA4's content_group, and the fact area on a fact page.
  function group() {
    if (path === '/') return 'home';
    if (path === '/facts' || path === '/f') return 'facts_index';
    if (/^\/(facts|f)\//.test(path)) return path === '/facts/publishers' ? 'docs' : 'fact';
    if (/^\/changes/.test(path)) return 'changes';
    if (/^\/(protocol|api)/.test(path)) return 'docs';
    if (/^\/r\//.test(path)) return 'citation';
    if (/^\/enquire/.test(path)) return 'commercial';
    if (/^\/(privacy|terms)/.test(path)) return 'legal';
    return 'other';
  }
  function factArea() { var m = /^\/(?:facts|f)\/([a-z]{2}\/[a-z0-9-]+)\//.exec(path); return m ? m[1] : undefined; }

  function gtag() { window.dataLayer.push(arguments); }
  function ev(name, params) { if (on) gtag('event', name, params || {}); }
  function loadGa() {
    if (on) return;
    on = true;
    window.dataLayer = window.dataLayer || [];
    gtag('consent', 'default', { analytics_storage: 'granted', ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied' });
    gtag('js', new Date());
    gtag('config', GA, { content_group: group(), fact_area: factArea() }); // the only page_view this page sends
    var s = d.createElement('script');
    s.async = true;
    s.src = 'https://www.googletagmanager.com/gtag/js?id=' + GA;
    d.head.appendChild(s);
  }

  function banner() {
    var b = d.createElement('div');
    b.setAttribute('role', 'region');
    b.setAttribute('aria-label', 'Analytics choice');
    b.style.cssText = 'position:fixed;left:0;right:0;bottom:0;background:#161b22;color:#e6edf3;border-top:1px solid #30363d;padding:10px 16px;font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;z-index:9;display:flex;flex-wrap:wrap;gap:8px 14px;align-items:center;justify-content:center';
    var t = d.createElement('span');
    t.appendChild(d.createTextNode('Count this visit with Google Analytics? It sets cookies. '));
    var a = d.createElement('a');
    a.href = '/privacy'; a.textContent = 'Privacy'; a.style.color = '#7ee787';
    t.appendChild(a);
    b.appendChild(t);
    function button(label, value) {
      var x = d.createElement('button');
      x.type = 'button'; x.textContent = label;
      x.style.cssText = 'font:inherit;padding:4px 12px;border-radius:6px;border:1px solid #30363d;cursor:pointer;background:' + (value === 'yes' ? '#238636;color:#fff' : 'transparent;color:#e6edf3');
      x.onclick = function () { store(value); b.remove(); beacon('consent_' + value); if (value === 'yes') loadGa(); };
      b.appendChild(x);
    }
    button('Allow', 'yes');
    button('No thanks', 'no');
    d.body.appendChild(b);
  }

  function start() {
    beacon('view');
    var choice = store();
    if (choice === 'yes') loadGa();
    else if (choice !== 'no' && n.globalPrivacyControl !== true && n.doNotTrack !== '1') banner();
    // /privacy carries a button with this id, to change the choice.
    var reset = d.getElementById('db-analytics-reset');
    if (reset) reset.onclick = function () { try { localStorage.removeItem(KEY); } catch (e) {} location.reload(); };
  }

  // "Engaged": the first trusted pointer, key or scroll event at least two seconds after load. Sent once.
  var t0 = Date.now(), engaged = false;
  function input(e) {
    if (engaged || !e.isTrusted || Date.now() - t0 < 2000) return;
    engaged = true;
    beacon('engaged');
  }
  ['pointerdown', 'keydown', 'scroll', 'touchstart'].forEach(function (k) { addEventListener(k, input, { passive: true, capture: true }); });

  // Copying code or an MCP address, and clicks that show intent. GA4 only, so only after "Allow".
  d.addEventListener('copy', function () {
    var sel = String(window.getSelection && window.getSelection() || '');
    var node = window.getSelection && window.getSelection().anchorNode;
    var el = node && (node.nodeType === 1 ? node : node.parentElement);
    if (el && el.closest && el.closest('pre,code')) ev('code_copy', { content_group: group() });
    if (/\/api\/mcp/.test(sel)) ev('mcp_install', { method: 'copy' });
  });
  d.addEventListener('click', function (e) {
    var a = e.target && e.target.closest && e.target.closest('a[href]');
    if (!a) return;
    var u;
    try { u = new URL(a.href, location.href); } catch (e2) { return; }
    if (u.protocol === 'mailto:') return ev('commercial_interest', { method: 'email' });
    if (u.hostname === 'github.com') return ev('dest_click', { dest: 'github' });
    if (/(^|\.)npmjs\.com$/.test(u.hostname)) return ev('dest_click', { dest: 'npm' });
    if (u.hostname !== location.hostname) return; // other outbound links: GA4's own enhanced measurement
    if (/^\/api\/mcp/.test(u.pathname)) return ev('mcp_install', { method: 'click' });
    if (/^\/enquire/.test(u.pathname)) return ev('commercial_interest', { method: 'enquire_link' });
    if (/^\/(api|openapi\.json|llms\.txt)/.test(u.pathname)) return ev('docs_open', { target: u.pathname.slice(0, 40) });
  }, true);

  if (d.readyState === 'loading') d.addEventListener('DOMContentLoaded', start); else start();
})();

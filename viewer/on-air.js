// On air: the station's live page of every device. Each card shows its
// state (✓, !, ✕) in a coloured band, its checks, meters for the host's
// temperature and CPU, the round trip, and the last 24 hours as a strip;
// it opens to charts over the last hour or day. The page listens to
// /v1/on-air/events, which sends the whole picture whenever it changes;
// times come as timestamps and the page counts the seconds itself.
(function () {
  'use strict';
  var grid = document.getElementById('onairRigs');
  var kpis = document.getElementById('onairSummary');
  if (!grid || !kpis) return;

  var MARK = {on_air: '✓', warning: '!', dead_air: '✕', off_air: '✕', asleep: '☾', no_report: '?'};

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function span(seconds) {
    if (seconds < 0) seconds = 0;
    if (seconds < 60) return Math.floor(seconds) + 's';
    if (seconds < 3600) return Math.floor(seconds / 60) + 'm';
    if (seconds < 86400) return Math.floor(seconds / 3600) + 'h ' + Math.floor((seconds % 3600) / 60) + 'm';
    return Math.floor(seconds / 86400) + 'd ' + Math.floor((seconds % 86400) / 3600) + 'h';
  }
  // A live duration: the element keeps its timestamp; tick() rewrites it.
  function since(iso, before, after) {
    var e = el('span', 'ago');
    e.dataset.t = iso;
    e.dataset.before = before || '';
    e.dataset.after = after || '';
    return e;
  }
  function tick() {
    var now = Date.now();
    var els = document.querySelectorAll('.onair .ago');
    for (var i = 0; i < els.length; i++) {
      var t = Date.parse(els[i].dataset.t);
      if (!isNaN(t)) els[i].textContent = els[i].dataset.before + span((now - t) / 1000) + els[i].dataset.after;
    }
  }
  function fmt(v) {
    if (v == null) return '–';
    return Math.abs(v) >= 100 ? String(Math.round(v)) : String(Math.round(v * 10) / 10);
  }
  function clock(unix, withDay) {
    var d = new Date(unix * 1000);
    var t = d.toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'});
    return withDay ? d.toLocaleDateString([], {month: 'short', day: 'numeric'}) + ' ' + t : t;
  }

  // --- Expand all, and the chart window: both remembered on this browser.
  var toggle = document.getElementById('onairToggle');
  var all = false, win = '1h', open = {};
  var hist = {}, fetched = {};
  try {
    all = localStorage.getItem('onair-expanded') === '1';
    win = localStorage.getItem('onair-window');
  } catch (e) { /* private mode */ }
  // How often each window's charts are fetched again.
  var EVERY = {'1h': 15e3, '24h': 60e3, '7d': 300e3, '30d': 300e3, '90d': 300e3};
  if (!EVERY[win]) win = '1h';
  function stored() { return win === '7d' || win === '30d' || win === '90d'; }
  // Charts per row: an open card spans that many board columns, as far as the board has them.
  var cols = 2;
  try { cols = parseInt(localStorage.getItem('onair-cols'), 10) || 2; } catch (e) { /* private mode */ }
  if (cols < 1 || cols > 3) cols = 2;
  function showCols() {
    var have = Math.max(1, Math.floor((grid.clientWidth + 14) / 284)); // .onair-grid: 270px columns, 14px gap
    grid.style.setProperty('--oa-cols', Math.min(cols, have));
    var bs = document.querySelectorAll('.onair-cols button');
    for (var i = 0; i < bs.length; i++) bs[i].setAttribute('aria-pressed', String(+bs[i].dataset.cols === cols));
  }
  var colBtns = document.querySelectorAll('.onair-cols button');
  for (var ci = 0; ci < colBtns.length; ci++) {
    colBtns[ci].addEventListener('click', function () {
      cols = +this.dataset.cols;
      try { localStorage.setItem('onair-cols', String(cols)); } catch (e) { /* private mode */ }
      showCols();
    });
  }
  showCols();

  // Which charts an open card shows: a preset, or the viewer's own pick.
  var CHARTS = ['Temperature', 'CPU', 'CPU load', 'Memory', 'Roadie memory', 'Swap', 'Storage', 'Disk writes', 'Video', 'Video drops',
    'Uplink in', 'Uplink out', 'Network in', 'Network out', 'Round trip', 'API calls', 'Vibium sessions'];
  var BASIC = ['Temperature', 'CPU', 'Memory', 'Storage', 'Uplink in', 'Uplink out'];
  var PICKS = {basic: 'Basic', all: 'All', own: 'Custom'};
  var PICK_TIPS = {basic: 'Temperature, CPU, memory, storage and uplink traffic', all: 'Every chart the host has numbers for', own: 'The charts ticked below'};
  var pick = 'basic', own = BASIC.slice();
  try {
    if (PICKS[localStorage.getItem('onair-charts')]) pick = localStorage.getItem('onair-charts');
    var saved = JSON.parse(localStorage.getItem('onair-charts-own') || 'null');
    if (Array.isArray(saved)) own = saved.filter(function (n) { return typeof n === 'string'; });
  } catch (e) { /* private mode */ }
  function shown(name) { return pick === 'all' || (pick === 'own' ? own : BASIC).indexOf(name) >= 0; }
  var pickBox = document.getElementById('onairPick'), pickMenu = document.getElementById('onairPickMenu');
  var pickBtns = {}, pickChecks = {};
  function showPick() {
    var name = document.getElementById('onairPickName');
    if (name) name.textContent = PICKS[pick];
    Object.keys(pickBtns).forEach(function (p) { pickBtns[p].setAttribute('aria-pressed', String(p === pick)); });
    Object.keys(pickChecks).forEach(function (n) { pickChecks[n].checked = shown(n); });
  }
  function setPick(p, list) {
    pick = p;
    if (list) own = list;
    try {
      localStorage.setItem('onair-charts', pick);
      localStorage.setItem('onair-charts-own', JSON.stringify(own));
    } catch (e) { /* private mode */ }
    showPick();
    var bs = grid.querySelectorAll('.charts');
    for (var j = 0; j < bs.length; j++) if (hist[bs[j].dataset.rig]) drawCharts(bs[j], hist[bs[j].dataset.rig]);
    if (typeof apply === 'function') apply();
  }
  function addCheck(name) {
    var l = el('label'), c = el('input');
    c.type = 'checkbox';
    c.addEventListener('change', function () {
      var list = Object.keys(pickChecks).filter(function (n) { return pickChecks[n].checked; });
      setPick('own', list);
    });
    l.appendChild(c);
    l.appendChild(document.createTextNode(name));
    pickMenu.appendChild(l);
    pickChecks[name] = c;
  }
  // A metric a rig made up gets a box of its own the first time it is seen.
  function knowChart(name) {
    if (!pickMenu || pickChecks[name]) return;
    addCheck(name);
    pickChecks[name].checked = shown(name);
  }
  if (pickBox && pickMenu) {
    var presets = el('div', 'presets');
    Object.keys(PICKS).forEach(function (p) {
      var b = el('button', 'btn small', PICKS[p]);
      b.type = 'button';
      b.title = PICK_TIPS[p];
      b.addEventListener('click', function () { setPick(p); });
      presets.appendChild(b);
      pickBtns[p] = b;
    });
    pickMenu.appendChild(presets);
    CHARTS.forEach(addCheck);
    showPick();
    document.addEventListener('click', function (e) { if (pickBox.open && !pickBox.contains(e.target)) pickBox.open = false; });
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape' || !pickBox.open) return;
      pickBox.open = false;
      pickBox.querySelector('summary').focus();
    });
  }
  function showControls() {
    if (toggle) {
      toggle.textContent = all ? 'Collapse all' : 'Expand all';
      toggle.setAttribute('aria-pressed', String(all));
    }
    var bs = document.querySelectorAll('.onair-window button');
    for (var i = 0; i < bs.length; i++) bs[i].setAttribute('aria-pressed', String(bs[i].dataset.window === win));
  }
  if (toggle) {
    toggle.addEventListener('click', function () {
      all = !all;
      open = {};
      try { localStorage.setItem('onair-expanded', all ? '1' : '0'); } catch (e) { /* private mode */ }
      var ds = grid.querySelectorAll('details.oa-more');
      for (var i = 0; i < ds.length; i++) ds[i].open = all;
      showControls();
      refreshCharts(false);
    });
  }
  function pickWindow() {
    win = this.dataset.window;
    try { localStorage.setItem('onair-window', win); } catch (e) { /* private mode */ }
    hist = {}; fetched = {};
    showControls();
    refreshCharts(true);
    refreshFleet(false);
  }
  var winBtns = document.querySelectorAll('.onair-window button');
  for (var wi = 0; wi < winBtns.length; wi++) winBtns[wi].addEventListener('click', pickWindow);
  // The 90-day window is offered only when the station keeps that long.
  function offer90(maxAge) {
    var group = document.querySelector('.onair-window');
    var have = group && group.querySelector('[data-window="90d"]');
    var keeps = maxAge === 0 || maxAge >= 90 * 86400;
    if (group && keeps && !have) {
      var b = el('button', 'btn small', '90d');
      b.type = 'button';
      b.dataset.window = '90d';
      b.title = 'The last 90 days in the charts and the table, from the history the station keeps';
      b.addEventListener('click', pickWindow);
      group.appendChild(b);
      showControls();
    } else if (!keeps) {
      if (have) have.remove();
      if (win === '90d') pickWindow.call({dataset: {window: '30d'}});
    }
  }
  showControls();

  // --- The board zooms and pans like a map: pinch (trackpad or touch),
  // Ctrl/⌘ with the wheel, or the buttons; drag or scroll to move. The
  // cards keep their layout, the board just scales, so the sidebar and the
  // controls above never change size.
  var vp = document.getElementById('onairViewport');
  var canvas = document.getElementById('onairCanvas');
  var zoomLabel = document.getElementById('onairZoomReset');
  var ZMIN = 0.25, ZMAX = 5;
  var view = {x: 0, y: 0, z: 1};
  try { view.z = Math.min(ZMAX, Math.max(ZMIN, parseFloat(localStorage.getItem('onair-zoom')) || 1)); } catch (e) { /* private mode */ }

  function apply() {
    if (!canvas) return;
    // Keep some of the board in sight, whatever the pan.
    var vw = vp.clientWidth, vh = vp.clientHeight;
    var cw = canvas.offsetWidth * view.z, ch = canvas.offsetHeight * view.z;
    var keep = 80;
    view.x = Math.min(vw - keep, Math.max(keep - cw, view.x));
    view.y = Math.min(vh - keep, Math.max(keep - ch, view.y));
    canvas.style.transform = 'translate(' + view.x + 'px,' + view.y + 'px) scale(' + view.z + ')';
    if (zoomLabel) zoomLabel.textContent = Math.round(view.z * 100) + '%';
  }
  // Zoom to z keeping the board point under (px, py), in viewport pixels,
  // where it is.
  function zoomAt(z, px, py) {
    z = Math.min(ZMAX, Math.max(ZMIN, z));
    if (px == null) { px = vp.clientWidth / 2; py = vp.clientHeight / 2; }
    view.x = px - (px - view.x) * (z / view.z);
    view.y = py - (py - view.y) * (z / view.z);
    view.z = z;
    try { localStorage.setItem('onair-zoom', String(Math.round(z * 100) / 100)); } catch (e) { /* private mode */ }
    apply();
  }
  function local(e) {
    var r = vp.getBoundingClientRect();
    return {x: e.clientX - r.left, y: e.clientY - r.top};
  }
  // The board is as wide as the space it has at 100%, and the viewport
  // fills the window below the controls.
  function layout() {
    if (!vp) return;
    var top = vp.getBoundingClientRect().top;
    vp.style.height = Math.max(240, window.innerHeight - top - 16) + 'px';
    canvas.style.width = vp.clientWidth - 4 + 'px';
    showCols();
    apply();
  }
  function fit() {
    var cw = canvas.offsetWidth, ch = canvas.offsetHeight;
    var z = Math.min(1, (vp.clientWidth - 8) / cw, (vp.clientHeight - 8) / ch);
    view = {x: (vp.clientWidth - cw * z) / 2, y: 4, z: Math.max(ZMIN, z)};
    try { localStorage.setItem('onair-zoom', String(Math.round(view.z * 100) / 100)); } catch (e) { /* private mode */ }
    apply();
  }

  if (vp && canvas) {
    layout();
    window.addEventListener('resize', layout);
    var zi = document.getElementById('onairZoomIn'), zo = document.getElementById('onairZoomOut'), zf = document.getElementById('onairZoomFit');
    if (zi) zi.addEventListener('click', function () { zoomAt(view.z * 1.2); });
    if (zo) zo.addEventListener('click', function () { zoomAt(view.z / 1.2); });
    if (zf) zf.addEventListener('click', fit);
    if (zoomLabel) zoomLabel.addEventListener('click', function () { view = {x: 0, y: 0, z: view.z}; zoomAt(1, 0, 0); });

    // Wheel: with Ctrl/⌘ (and trackpad pinches, which arrive that way) it
    // zooms at the pointer; otherwise it moves the board.
    vp.addEventListener('wheel', function (e) {
      e.preventDefault();
      var unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? vp.clientHeight : 1;
      if (e.ctrlKey || e.metaKey) {
        var p = local(e);
        zoomAt(view.z * Math.exp(-e.deltaY * unit * 0.0025), p.x, p.y);
      } else {
        view.x -= (e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX) * unit;
        if (!e.shiftKey) view.y -= e.deltaY * unit;
        apply();
      }
    }, {passive: false});

    // Pointers: one drags the board, two pinch it. Presses on links,
    // buttons, a card's Charts summary or a chart are theirs, not a drag.
    var pts = {}, drag = null, pinch = null;
    function interactive(t) { return t.closest && t.closest('a, button, summary, svg, input, select, textarea'); }
    function two() {
      var ids = Object.keys(pts);
      return ids.length === 2 ? [pts[ids[0]], pts[ids[1]]] : null;
    }
    vp.addEventListener('pointerdown', function (e) {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (interactive(e.target) && e.pointerType === 'mouse') return;
      pts[e.pointerId] = local(e);
      var p2 = two();
      if (p2) {
        drag = null;
        pinch = {d: Math.hypot(p2[0].x - p2[1].x, p2[0].y - p2[1].y), z: view.z,
          cx: (p2[0].x + p2[1].x) / 2, cy: (p2[0].y + p2[1].y) / 2, x: view.x, y: view.y};
      } else {
        drag = {x: pts[e.pointerId].x, y: pts[e.pointerId].y, vx: view.x, vy: view.y, moved: false};
      }
    });
    vp.addEventListener('pointermove', function (e) {
      if (!(e.pointerId in pts)) return;
      pts[e.pointerId] = local(e);
      var p2 = two();
      if (pinch && p2) {
        var d = Math.hypot(p2[0].x - p2[1].x, p2[0].y - p2[1].y);
        var cx = (p2[0].x + p2[1].x) / 2, cy = (p2[0].y + p2[1].y) / 2;
        var z = Math.min(ZMAX, Math.max(ZMIN, pinch.z * d / pinch.d));
        // The board point under the pinch's start stays under its middle.
        view.z = z;
        view.x = cx - (pinch.cx - pinch.x) * (z / pinch.z);
        view.y = cy - (pinch.cy - pinch.y) * (z / pinch.z);
        apply();
      } else if (drag) {
        var dx = pts[e.pointerId].x - drag.x, dy = pts[e.pointerId].y - drag.y;
        if (!drag.moved && Math.hypot(dx, dy) < 4) return; // a click, so far
        if (!drag.moved) { drag.moved = true; vp.classList.add('dragging'); vp.setPointerCapture(e.pointerId); }
        view.x = drag.vx + dx;
        view.y = drag.vy + dy;
        apply();
      }
    });
    function up(e) {
      delete pts[e.pointerId];
      if (pinch && !two()) {
        pinch = null;
        try { localStorage.setItem('onair-zoom', String(Math.round(view.z * 100) / 100)); } catch (err) { /* private mode */ }
      }
      if (drag && drag.moved) {
        // A drag that ends on a link or a summary must not also open it.
        vp.addEventListener('click', function swallow(ev) { ev.stopPropagation(); ev.preventDefault(); }, {capture: true, once: true});
      }
      drag = null;
      vp.classList.remove('dragging');
    }
    vp.addEventListener('pointerup', up);
    vp.addEventListener('pointercancel', up);

    // Safari's own pinch on a Mac trackpad.
    var gz = null;
    vp.addEventListener('gesturestart', function (e) { e.preventDefault(); gz = {z: view.z, p: local(e)}; });
    vp.addEventListener('gesturechange', function (e) { e.preventDefault(); if (gz) zoomAt(gz.z * e.scale, gz.p.x, gz.p.y); });
    vp.addEventListener('gestureend', function (e) { e.preventDefault(); gz = null; });

    // Keys, when the board has focus: arrows move it, + − 0 zoom.
    vp.addEventListener('keydown', function (e) {
      var stepPx = 60;
      switch (e.key) {
        case 'ArrowLeft': view.x += stepPx; break;
        case 'ArrowRight': view.x -= stepPx; break;
        case 'ArrowUp': view.y += stepPx; break;
        case 'ArrowDown': view.y -= stepPx; break;
        case '+': case '=': zoomAt(view.z * 1.2); e.preventDefault(); return;
        case '-': case '_': zoomAt(view.z / 1.2); e.preventDefault(); return;
        case '0': view = {x: 0, y: 0, z: view.z}; zoomAt(1, 0, 0); e.preventDefault(); return;
        default: return;
      }
      e.preventDefault();
      apply();
    });
    apply();
  }

  // --- The summary strip.
  function kpi(label, value, small, icon, hero) {
    var k = el('div', 'oa-kpi' + (hero ? ' hero' : ''));
    var l = el('div', 'k');
    if (icon) l.appendChild(el('span', 'ic ' + icon[0], icon[1]));
    l.appendChild(document.createTextNode(label));
    k.appendChild(l);
    var v = el('div', 'v', value);
    if (small) v.appendChild(el('small', null, small));
    k.appendChild(v);
    return k;
  }
  function summary(v) {
    var c = v.counts || {};
    var total = 0;
    for (var s in c) total += c[s];
    var bad = (c.dead_air || 0) + (c.off_air || 0), warn = c.warning || 0;
    var issues = 0, hottest = null;
    (v.rigs || []).forEach(function (r) {
      issues += (r.issues_24h || []).length;
      if (r.online && r.host && r.host.temp_c && (!hottest || r.host.temp_c > hottest.t)) hottest = {t: r.host.temp_c, name: r.name};
    });
    kpis.textContent = '';
    kpis.appendChild(kpi('On air', String(c.on_air || 0), '/ ' + total, ['ok', '✓'], true));
    kpis.appendChild(kpi('Need attention', String(bad), null, bad ? ['bad', '✕'] : null));
    kpis.appendChild(kpi('Warnings', String(warn), null, warn ? ['warn', '!'] : null));
    kpis.appendChild(kpi('Issues', String(issues), 'last 24 h'));
    if (hottest) kpis.appendChild(kpi('Hottest host', Math.round(hottest.t) + ' °C', hottest.name));
    document.title = (bad ? '(' + bad + ') ' : '') + document.title.replace(/^\(\d+\) /, '');
  }

  // --- One card.
  function reason(d) {
    switch (d.state) {
      case 'warning': return d.warning || 'needs watching';
      case 'off_air': return 'host offline';
      case 'no_report': return 'not reporting';
      case 'asleep': return 'asleep';
      case 'dead_air':
        var bad = (d.checks || []).filter(function (c) { return !c.ok; })[0];
        return bad ? ({USB: 'off USB', Audio: 'no audio', Video: 'no video'}[bad.name] || bad.name + ' failing') : 'not usable';
    }
    return 'on air';
  }
  function meter(label, value, unit, max, warnAt, badAt) {
    var row = el('div', 'oa-row');
    row.appendChild(el('span', null, label));
    var sev = value >= badAt ? ' bad' : value >= warnAt ? ' warn' : '';
    var m = el('div', 'oa-meter' + sev);
    m.setAttribute('role', 'meter');
    m.setAttribute('aria-label', label);
    m.setAttribute('aria-valuemin', '0');
    m.setAttribute('aria-valuemax', String(max));
    m.setAttribute('aria-valuenow', String(value));
    var fill = el('i');
    fill.style.width = Math.max(2, Math.min(100, (value / max) * 100)) + '%';
    m.appendChild(fill);
    row.appendChild(m);
    row.appendChild(el('span', 'val', fmt(value) + ' ' + unit));
    return row;
  }
  // The last 24 hours in 48 half-hour blocks, red where there was an issue.
  function strip(rig) {
    var row = el('div', 'oa-row');
    row.appendChild(el('span', null, '24 h'));
    var s = el('div', 'oa-strip');
    var now = Date.now() / 1000;
    var counts = [];
    for (var k = 0; k < 48; k++) counts.push(0);
    (rig.issues_24h || []).forEach(function (t) {
      var i = 47 - Math.floor((now - t) / 1800);
      if (i >= 0 && i < 48) counts[i]++;
    });
    var n = (rig.issues_24h || []).length;
    for (var i = 0; i < 48; i++) {
      var b = el('span', counts[i] ? 'issue' : '');
      var from = now - (48 - i) * 1800;
      b.title = clock(from) + '–' + clock(from + 1800) + ': ' + (counts[i] ? counts[i] + (counts[i] === 1 ? ' issue' : ' issues') : 'no issues');
      s.appendChild(b);
    }
    s.setAttribute('role', 'img');
    s.setAttribute('aria-label', n + (n === 1 ? ' issue' : ' issues') + ' in the last 24 hours');
    row.appendChild(s);
    row.appendChild(el('span', 'val', n ? n + (n === 1 ? ' issue' : ' issues') : 'none'));
    return row;
  }

  function card(d, rig) {
    var c = el('article', 'oa-card ' + d.state.replace('_', '-'));

    var band = el('div', 'oa-band');
    var mark = el('span', 'oa-mark', MARK[d.state] || '?');
    mark.setAttribute('aria-hidden', 'true');
    band.appendChild(mark);
    var who = el('div', 'oa-who');
    who.appendChild(el('div', 'oa-host', rig.name));
    who.appendChild(el('div', 'oa-dev', d.name));
    var why = el('div', 'oa-why', reason(d));
    if (d.state === 'warning' && d.warning === d.last_issue && d.last_issue_at) why.appendChild(since(d.last_issue_at, ' · ', ' ago'));
    else if ((d.state === 'dead_air' || d.state === 'asleep') && d.since) why.appendChild(since(d.since, ' · for ', ''));
    who.appendChild(why);
    band.appendChild(who);
    if (d.holder) {
      var iu = el('span', 'oa-inuse', 'in use');
      iu.title = 'In use by ' + d.holder;
      band.appendChild(iu);
    }
    c.appendChild(band);

    var body = el('div', 'oa-body');
    if (d.checks && d.checks.length) {
      var checks = el('div', 'oa-checks');
      d.checks.forEach(function (k) {
        var x = el('span', 'c ' + (k.ok ? 'ok' : 'bad'), k.name);
        x.appendChild(el('b', null, k.ok ? '✓' : '✕'));
        if (k.detail) x.title = k.name + ': ' + k.detail;
        checks.appendChild(x);
      });
      body.appendChild(checks);
    }
    if (rig.online && rig.host && rig.host.temp_c) body.appendChild(meter('Temp', rig.host.temp_c, '°C', 90, 70, 80));
    if (rig.online && rig.cpu != null) body.appendChild(meter('CPU', rig.cpu, '%', 100, 75, 95));
    if (rig.online && rig.rtt_ms != null) {
      var link = el('div', 'oa-row');
      link.appendChild(el('span', null, 'Link'));
      link.appendChild(el('span', null, 'round trip'));
      link.appendChild(el('span', 'val', fmt(rig.rtt_ms) + ' ms'));
      body.appendChild(link);
    }
    body.appendChild(strip(rig));
    var lastLine = el('div', 'oa-last');
    if (d.last_issue && d.last_issue_at) {
      lastLine.appendChild(document.createTextNode('Last issue: ' + d.last_issue));
      lastLine.appendChild(since(d.last_issue_at, ', ', ' ago'));
    } else if (d.state !== 'off_air' && d.state !== 'no_report') {
      lastLine.textContent = 'No issues logged.';
    }
    if (lastLine.firstChild) body.appendChild(lastLine);
    c.appendChild(body);

    var more = el('details', 'oa-more');
    more.open = d.id in open ? open[d.id] : all;
    more.addEventListener('toggle', function () { open[d.id] = more.open; if (more.open) refreshCharts(false); });
    more.appendChild(el('summary', null, 'Charts and details'));
    var inner = el('div', 'inner');
    if (d.note) inner.appendChild(el('p', null, d.note));
    var charts = el('div', 'charts');
    charts.dataset.rig = rig.id;
    inner.appendChild(charts);
    if (hist[rig.id]) drawCharts(charts, hist[rig.id]);
    var today = (d.counts || []).filter(function (k) { return k.n > 0; });
    inner.appendChild(el('p', null, today.length ? 'Today: ' + today.map(function (k) { return k.name + ' ' + k.n; }).join(', ') + '.' : 'Nothing counted today.'));
    if (d.holder) {
      var h = el('p', null, 'In use by ' + d.holder);
      if (d.held) h.appendChild(since(d.held, ' for ', ''));
      inner.appendChild(h);
    }
    var host = [];
    if (rig.host) {
      if (rig.host.throttled) host.push(rig.host.throttled);
      if (rig.host.uptime_s) host.push('up ' + span(rig.host.uptime_s));
      if (rig.host.os) host.push(rig.host.os);
    }
    if (rig.version) host.push('Roadie ' + rig.version);
    var hp = el('p', 'mono', host.join(' · '));
    if (rig.reported) hp.appendChild(since(rig.reported, (host.length ? ' · ' : '') + 'reported ', ' ago'));
    inner.appendChild(hp);
    var a = el('a', null, 'View ' + (d.title || d.name));
    a.href = '/devices/' + d.id + '/view';
    inner.appendChild(el('p')).appendChild(a);
    more.appendChild(inner);
    c.appendChild(more);
    return c;
  }

  // --- Charts, fetched for opened cards from /v1/on-air/history.
  var SVGNS = 'http://www.w3.org/2000/svg';
  function svg(tag, attrs) {
    var e = document.createElementNS(SVGNS, tag);
    for (var k in attrs) e.setAttribute(k, attrs[k]);
    return e;
  }

  // One chart: a line over the window with the area under it, the rig's
  // issues as red ticks, and a crosshair with the value under the pointer.
  function sparkline(m, h) {
    var W = 300, H = 40;
    var box = el('div', 'oa-spark');
    var vals = m.values || [], peaks = m.max || null;
    var unit = m.unit ? ' ' + m.unit : '';
    var lastV = null, lo = Infinity, hi = -Infinity, top = -Infinity;
    vals.forEach(function (v) { if (v == null) return; lastV = v; lo = Math.min(lo, v); hi = Math.max(hi, v); });
    if (peaks) peaks.forEach(function (v) { if (v != null) top = Math.max(top, v); });
    hi = Math.max(hi, top);
    var head = el('div', 'head');
    head.appendChild(el('span', null, m.name));
    head.appendChild(el('b', null, fmt(lastV) + (top > -Infinity ? ' · peak ' + fmt(top) : '') + unit));
    box.appendChild(head);
    var s = svg('svg', {viewBox: '0 0 ' + W + ' ' + H, preserveAspectRatio: 'none', role: 'img'});
    s.setAttribute('aria-label', m.name + (lo === Infinity ? ': no data yet' : ': ' + fmt(lo) + ' to ' + fmt(hi) + (m.unit ? ' ' + m.unit : '')));
    box.appendChild(s);
    if (lo === Infinity) return box;
    if ((lo > 0 && /KB\/s|\/min|%/.test(m.unit || '')) || m.name === 'Vibium sessions') lo = 0;
    var range = hi - lo || 1, n = vals.length;
    function X(i) { return n > 1 ? (i / (n - 1)) * W : W / 2; }
    function Y(v) { return H - 3 - ((v - lo) / range) * (H - 6); }
    var line = '', area = '', inRun = false, prev = -1;
    vals.forEach(function (v, i) {
      if (v == null) {
        if (inRun) area += 'L' + X(prev).toFixed(1) + ' ' + H + 'Z';
        inRun = false;
        return;
      }
      var p = X(i).toFixed(1) + ' ' + Y(v).toFixed(1);
      if (!inRun) {
        line += 'M' + p;
        area += 'M' + X(i).toFixed(1) + ' ' + H + 'L' + p;
        inRun = true;
      } else {
        line += 'L' + p;
        area += 'L' + p;
      }
      prev = i;
    });
    if (inRun) area += 'L' + X(prev).toFixed(1) + ' ' + H + 'Z';
    s.appendChild(svg('path', {d: area, class: 'area'}));
    if (peaks) {
      var pk = '', pen = false;
      peaks.forEach(function (v, i) {
        if (v == null) { pen = false; return; }
        pk += (pen ? 'L' : 'M') + X(i).toFixed(1) + ' ' + Y(v).toFixed(1);
        pen = true;
      });
      s.appendChild(svg('path', {d: pk, class: 'peak', 'vector-effect': 'non-scaling-stroke'}));
    }
    s.appendChild(svg('path', {d: line, class: 'line', 'vector-effect': 'non-scaling-stroke'}));
    var total = n * h.step_s;
    (h.issues || []).forEach(function (t) {
      var x = ((t - h.start) / total) * W;
      if (x >= 0 && x <= W) s.appendChild(svg('line', {x1: x, x2: x, y1: H - 7, y2: H, class: 'tick', 'vector-effect': 'non-scaling-stroke'}));
    });
    var cross = svg('line', {y1: 0, y2: H, class: 'cross', 'vector-effect': 'non-scaling-stroke', visibility: 'hidden'});
    s.appendChild(cross);
    var tip = null;
    function show(e) {
      var r = s.getBoundingClientRect();
      var f = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
      var i = Math.round(f * (n - 1));
      var x = X(i);
      cross.setAttribute('x1', x);
      cross.setAttribute('x2', x);
      cross.setAttribute('visibility', 'visible');
      if (!tip) { tip = el('div', 'oa-tip'); box.appendChild(tip); }
      tip.textContent = vals[i] == null ? 'no data' : fmt(vals[i]) + unit + (peaks && peaks[i] != null ? ' · peak ' + fmt(peaks[i]) + unit : '');
      tip.appendChild(el('span', null, clock(h.start + i * h.step_s, h.step_s >= 1800)));
      tip.style.left = (f * 100) + '%';
      tip.style.top = (s.offsetTop - 4) + 'px';
    }
    function hide() {
      cross.setAttribute('visibility', 'hidden');
      if (tip) { tip.remove(); tip = null; }
    }
    s.addEventListener('pointermove', show);
    s.addEventListener('pointerdown', show);
    s.addEventListener('pointerleave', hide);
    return box;
  }

  function drawCharts(into, h) {
    into.textContent = '';
    var ms = (h.metrics || []).filter(function (m) { return (m.values || []).some(function (v) { return v != null; }); });
    if (!ms.length) {
      into.appendChild(el('p', 'muted', stored() ? 'Nothing kept yet: the first sample is stored 5 minutes after the host reports.' : 'Charts fill in as the host reports.'));
      return;
    }
    ms.forEach(function (m) { knowChart(m.name); });
    var vis = ms.filter(function (m) { return shown(m.name); });
    if (!vis.length && pick === 'basic') vis = ms; // a host with none of the basics still shows what it has
    vis.forEach(function (m) { into.appendChild(sparkline(m, h)); });
    var p = el('p', 'oa-export');
    if (vis.length < ms.length) p.appendChild(document.createTextNode(vis.length + ' of ' + ms.length + ' charts shown'));
    if (stored() && h.rig) {
      if (p.firstChild) p.appendChild(document.createTextNode(' · '));
      var a = el('a', null, 'CSV');
      a.href = '/v1/on-air/samples?rig=' + encodeURIComponent(h.rig) + '&window=' + encodeURIComponent(h.window) + '&format=csv';
      a.title = 'Every stored sample of this host over the window';
      p.appendChild(a);
    }
    if (p.firstChild) into.appendChild(p);
  }

  // Fetch the charts of every opened card's rig, at most every EVERY[win] unless forced.
  function refreshCharts(force) {
    var boxes = grid.querySelectorAll('details.oa-more[open] .charts');
    var seen = {};
    for (var i = 0; i < boxes.length; i++) {
      var id = boxes[i].dataset.rig;
      if (seen[id]) continue;
      seen[id] = true;
      if (!force && Date.now() - (fetched[id] || 0) < EVERY[win]) continue;
      fetched[id] = Date.now();
      (function (id, w) {
        fetch('/v1/on-air/history?rig=' + encodeURIComponent(id) + '&window=' + w, {credentials: 'same-origin'})
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (h) {
            if (!h || w !== win) return;
            hist[id] = h;
            var bs = grid.querySelectorAll('.charts');
            for (var j = 0; j < bs.length; j++) if (bs[j].dataset.rig === id) drawCharts(bs[j], h);
          })
          .catch(function () { /* next round */ });
      })(id, win);
    }
  }
  setInterval(function () { refreshCharts(false); }, 5000);

  // --- The fleet table: every host's peaks side by side, from /v1/on-air/summary.
  var fleetBox = document.getElementById('onairFleet');
  var FLEET_COLS = [
    {metric: 'Temperature', stat: 'peak', label: 'Temp peak', warnAt: 80},
    {metric: 'CPU', stat: 'peak', label: 'CPU peak'},
    {metric: 'Memory', stat: 'peak', label: 'Memory peak'},
    {metric: 'Storage', stat: 'last', label: 'Storage'}
  ];
  var WORDS = {'24h': '24 hours', '7d': '7 days', '30d': '30 days', '90d': '90 days'};
  var RANK = {off_air: 0, dead_air: 1, warning: 2, no_report: 3, asleep: 4, on_air: 5};
  var fleet = null, fleetAt = 0, fleetFor = '', sortKey = 'state', sortDir = 1, lastView = null;
  var fleetBody = null, fleetTitle = null;
  function fleetWindow() { return win === '1h' ? '24h' : win; }
  function num(v, unit) {
    return (Math.abs(v) >= 1000 ? Math.round(v).toLocaleString() : fmt(v)) + (unit ? ' ' + unit : '');
  }
  function stat(rig, name) {
    var ms = rig.metrics || [];
    for (var i = 0; i < ms.length; i++) if (ms[i].name === name) return ms[i];
    return null;
  }
  function offline(rig) {
    var m = 0;
    (rig.gaps || []).forEach(function (g) { m += g.minutes; });
    return m;
  }
  // The worst of a host's devices, and where its cards come in the board.
  function live(id) {
    var rigs = (lastView && lastView.rigs) || [];
    for (var i = 0; i < rigs.length; i++) {
      if (rigs[i].id !== id) continue;
      var worst = null;
      (rigs[i].devices || []).forEach(function (d) { if (!worst || RANK[d.state] < RANK[worst.state]) worst = d; });
      return {order: i, device: worst};
    }
    return {order: 1e6, device: null};
  }
  function sortValue(rig, key) {
    if (key === 'host') return rig.name;
    if (key === 'offline') return rig.samples ? offline(rig) : null;
    for (var i = 0; i < FLEET_COLS.length; i++) {
      if (FLEET_COLS[i].metric !== key) continue;
      var s = stat(rig, key);
      return s ? s[FLEET_COLS[i].stat] : null;
    }
    return live(rig.id).order;
  }
  function heading(tr, label, key, numeric) {
    var th = el('th', numeric ? 'num' : null);
    th.scope = 'col';
    var b = el('button', null, label);
    b.type = 'button';
    if (sortKey === key) th.setAttribute('aria-sort', sortDir < 0 ? 'descending' : 'ascending');
    b.addEventListener('click', function () {
      if (sortKey === key) sortDir = -sortDir; else { sortKey = key; sortDir = key === 'host' || key === 'state' ? 1 : -1; }
      drawFleet();
    });
    th.appendChild(b);
    tr.appendChild(th);
  }
  function drawFleet() {
    if (!fleetBox || !fleet) return;
    if (!fleetBody) {
      var box = el('details', 'oa-fleet');
      var open = true;
      try { open = localStorage.getItem('onair-fleet') !== '0'; } catch (e) { /* private mode */ }
      box.open = open;
      box.addEventListener('toggle', function () {
        try { localStorage.setItem('onair-fleet', box.open ? '1' : '0'); } catch (e) { /* private mode */ }
        if (typeof apply === 'function') apply();
      });
      var sum = el('summary');
      fleetTitle = el('span');
      sum.appendChild(fleetTitle);
      var help = el('p', 'note help', 'Each host\'s peaks over the time picked above (1h shows the last 24 hours). Offline adds up gaps of 10 minutes or more. Click a heading to sort. Hover a number for its mean and when it peaked.');
      help.hidden = true;
      var q = el('button', 'qhelp', '?');
      q.type = 'button';
      q.setAttribute('aria-label', 'What this table is');
      q.setAttribute('aria-expanded', 'false');
      q.addEventListener('click', function (e) {
        e.preventDefault(); // the summary would fold the table
        help.hidden = !help.hidden;
        q.setAttribute('aria-expanded', String(!help.hidden));
        if (typeof apply === 'function') apply();
      });
      sum.appendChild(q);
      box.appendChild(sum);
      box.appendChild(help);
      fleetBody = el('div');
      box.appendChild(fleetBody);
      fleetBox.appendChild(box);
    }
    fleetTitle.textContent = 'Hosts over the last ' + WORDS[fleet.window];
    fleetBody.textContent = '';
    var rigs = (fleet.rigs || []).slice();
    if (!rigs.some(function (r) { return r.samples; })) {
      fleetBody.appendChild(el('p', 'muted note', 'Nothing kept yet: the first sample is stored 5 minutes after a host reports.'));
      return;
    }
    var key = sortKey, dir = sortDir;
    rigs.sort(function (a, b) {
      var x = sortValue(a, key), y = sortValue(b, key);
      if (x == null || y == null) return (x == null) - (y == null); // hosts without the number go last
      if (typeof x === 'string') return dir * x.localeCompare(y, undefined, {numeric: true});
      return dir * (x - y);
    });
    var top = {};
    (fleet.fleet || []).forEach(function (f) { if (f.rigs > 1) top[f.name] = f.peak_rig; });
    var table = el('table'), head = el('thead'), tr = el('tr');
    heading(tr, 'Host', 'host');
    heading(tr, 'State', 'state');
    FLEET_COLS.forEach(function (c) { heading(tr, c.label, c.metric, true); });
    heading(tr, 'Offline', 'offline', true);
    head.appendChild(tr);
    table.appendChild(head);
    var body = el('tbody');
    rigs.forEach(function (rig) {
      var row = el('tr');
      var name = el('th', null, rig.name);
      name.scope = 'row';
      row.appendChild(name);
      var d = live(rig.id).device;
      var st = el('td', 'st');
      if (d) {
        st.appendChild(el('i', d.state.replace('_', '-'), MARK[d.state] || '?'));
        st.appendChild(document.createTextNode(reason(d)));
      }
      row.appendChild(st);
      FLEET_COLS.forEach(function (c) {
        var s = stat(rig, c.metric);
        var td = el('td', 'num', s ? num(s[c.stat], s.unit) : '–');
        if (s) {
          td.title = 'mean ' + num(s.mean, s.unit) + ' · 95% of the time under ' + num(s.p95, s.unit) + ' · peak ' + num(s.peak, s.unit) + ' on ' + clock(Date.parse(s.peak_at) / 1000, true);
          if (c.stat === 'peak' && top[c.metric] === rig.name) td.className += ' top';
          if (c.warnAt && s[c.stat] >= c.warnAt) td.className += ' hot';
        }
        row.appendChild(td);
      });
      var off = el('td', 'num');
      if (!rig.samples) off.textContent = 'no data';
      else if (!(rig.gaps || []).length) off.textContent = 'none';
      else {
        off.textContent = span(offline(rig) * 60);
        off.className += ' gap';
        off.title = rig.gaps.map(function (g) { return clock(Date.parse(g.from) / 1000, true) + ' for ' + span(g.minutes * 60); }).join('\n');
      }
      row.appendChild(off);
      body.appendChild(row);
    });
    table.appendChild(body);
    fleetBody.appendChild(table);
    var foot = el('p', 'note');
    foot.appendChild(document.createTextNode('Bold: the highest of the column. The same numbers for agents: '));
    var a = el('a', null, 'JSON');
    a.href = '/v1/on-air/summary?window=' + encodeURIComponent(fleet.window);
    foot.appendChild(a);
    foot.appendChild(document.createTextNode(' · every sample: '));
    var c = el('a', null, 'CSV');
    c.href = '/v1/on-air/samples?window=' + encodeURIComponent(fleet.window) + '&format=csv';
    foot.appendChild(c);
    fleetBody.appendChild(foot);
    if (typeof apply === 'function') apply();
  }
  // Fetched again every 5 minutes, as often as the station stores a sample.
  function refreshFleet(force) {
    if (!fleetBox) return;
    var w = fleetWindow();
    if (!force && fleetFor === w && Date.now() - fleetAt < 300e3) return;
    fleetAt = Date.now();
    fleetFor = w;
    fetch('/v1/on-air/summary?window=' + w, {credentials: 'same-origin'})
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (s) {
        if (!s) return;
        offer90(s.max_age_s);
        if (s.window !== fleetWindow()) return;
        fleet = s;
        drawFleet();
      })
      .catch(function () { fleetAt = 0; });
  }
  setInterval(function () { refreshFleet(false); }, 30000);

  // --- The whole picture.
  function render(v) {
    lastView = v;
    summary(v);
    drawFleet();
    refreshFleet(false);
    grid.textContent = '';
    (v.rigs || []).forEach(function (rig) {
      (rig.devices || []).forEach(function (d) { grid.appendChild(card(d, rig)); });
    });
    if (!grid.children.length) grid.appendChild(el('p', 'muted', 'No devices yet.'));
    if (typeof apply === 'function') apply();
    tick();
    refreshCharts(false);
  }

  var es = new EventSource('/v1/on-air/events');
  es.onmessage = function (e) {
    var v;
    try { v = JSON.parse(e.data); } catch (err) { return; }
    render(v);
  };
  es.onerror = function () {
    if (!kpis.querySelector('.reconnecting')) kpis.appendChild(el('span', 'muted reconnecting', 'Reconnecting…'));
  };
  setInterval(tick, 1000);
})();

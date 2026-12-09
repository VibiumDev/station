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
  function clock(unix) {
    return new Date(unix * 1000).toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'});
  }

  // --- Expand all, and the chart window: both remembered on this browser.
  var toggle = document.getElementById('onairToggle');
  var all = false, win = '1h', open = {};
  var hist = {}, fetched = {};
  try {
    all = localStorage.getItem('onair-expanded') === '1';
    win = localStorage.getItem('onair-window') === '24h' ? '24h' : '1h';
  } catch (e) { /* private mode */ }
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
  var winBtns = document.querySelectorAll('.onair-window button');
  for (var wi = 0; wi < winBtns.length; wi++) {
    winBtns[wi].addEventListener('click', function () {
      win = this.dataset.window;
      try { localStorage.setItem('onair-window', win); } catch (e) { /* private mode */ }
      hist = {}; fetched = {};
      showControls();
      refreshCharts(true);
    });
  }
  showControls();

  // --- Zoom: the cards only, not the sidebar or the controls. CSS zoom
  // reflows the grid, so zooming out fits more cards in a row. The point
  // under the pointer (or the middle of the window) stays where it was.
  var canvas = document.getElementById('onairCanvas');
  var zoomLabel = document.getElementById('onairZoomReset');
  var ZMIN = 0.4, ZMAX = 2;
  var zoom = 1;
  try { zoom = Math.min(ZMAX, Math.max(ZMIN, parseFloat(localStorage.getItem('onair-zoom')) || 1)); } catch (e) { /* private mode */ }
  function setZoom(z, anchorY) {
    z = Math.round(Math.min(ZMAX, Math.max(ZMIN, z)) * 100) / 100;
    if (!canvas) return;
    if (anchorY == null) anchorY = window.innerHeight / 2;
    var top = canvas.getBoundingClientRect().top + window.scrollY;
    var at = (window.scrollY + anchorY - top) / zoom; // the content position under the anchor
    zoom = z;
    canvas.style.zoom = String(z);
    if (zoomLabel) zoomLabel.textContent = Math.round(z * 100) + '%';
    try { localStorage.setItem('onair-zoom', String(z)); } catch (e) { /* private mode */ }
    if (at > 0) window.scrollTo(window.scrollX, top + at * z - anchorY);
  }
  function step(dir, anchorY) { setZoom(zoom * (dir > 0 ? 1.1 : 1 / 1.1), anchorY); }
  if (canvas) {
    canvas.style.zoom = String(zoom);
    if (zoomLabel) zoomLabel.textContent = Math.round(zoom * 100) + '%';
    var zi = document.getElementById('onairZoomIn'), zo = document.getElementById('onairZoomOut');
    if (zi) zi.addEventListener('click', function () { step(1); });
    if (zo) zo.addEventListener('click', function () { step(-1); });
    if (zoomLabel) zoomLabel.addEventListener('click', function () { setZoom(1); });
    // Ctrl/⌘ + wheel, and trackpad pinches (which arrive as a wheel with
    // ctrlKey): zoom the cards, not the browser.
    document.addEventListener('wheel', function (e) {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      setZoom(zoom * Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.002)), e.clientY);
    }, {passive: false});
    // Ctrl/⌘ with + − 0 on this page.
    document.addEventListener('keydown', function (e) {
      if (!e.ctrlKey && !e.metaKey) return;
      if (e.key === '+' || e.key === '=') { e.preventDefault(); step(1); }
      else if (e.key === '-' || e.key === '_') { e.preventDefault(); step(-1); }
      else if (e.key === '0') { e.preventDefault(); setZoom(1); }
    });
    // Two-finger pinch on a touch screen.
    var pinch = null;
    function dist(t) { return Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY); }
    canvas.addEventListener('touchstart', function (e) {
      if (e.touches.length === 2) pinch = {d: dist(e.touches), z: zoom, y: (e.touches[0].clientY + e.touches[1].clientY) / 2};
    }, {passive: true});
    canvas.addEventListener('touchmove', function (e) {
      if (!pinch || e.touches.length !== 2) return;
      e.preventDefault();
      setZoom(pinch.z * dist(e.touches) / pinch.d, pinch.y);
    }, {passive: false});
    canvas.addEventListener('touchend', function (e) { if (e.touches.length < 2) pinch = null; });
    // Safari's own pinch gesture on a Mac trackpad or an iPad.
    var gz = 1;
    document.addEventListener('gesturestart', function (e) { e.preventDefault(); gz = zoom; });
    document.addEventListener('gesturechange', function (e) { e.preventDefault(); setZoom(gz * e.scale, e.clientY); });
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
    var W = 300, H = 34;
    var box = el('div', 'oa-spark');
    var vals = m.values || [];
    var lastV = null, lo = Infinity, hi = -Infinity;
    vals.forEach(function (v) { if (v == null) return; lastV = v; lo = Math.min(lo, v); hi = Math.max(hi, v); });
    var head = el('div', 'head');
    head.appendChild(el('span', null, m.name));
    head.appendChild(el('b', null, fmt(lastV) + (m.unit ? ' ' + m.unit : '')));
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
      tip.textContent = vals[i] == null ? 'no data' : fmt(vals[i]) + (m.unit ? ' ' + m.unit : '');
      tip.appendChild(el('span', null, clock(h.start + i * h.step_s)));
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
      into.appendChild(el('p', 'muted', 'Charts fill in as the host reports.'));
      return;
    }
    ms.forEach(function (m) { into.appendChild(sparkline(m, h)); });
  }

  // Fetch the charts of every opened card's rig, at most every 15 s for
  // the hour and every minute for the day, unless forced.
  function refreshCharts(force) {
    var boxes = grid.querySelectorAll('details.oa-more[open] .charts');
    var seen = {};
    for (var i = 0; i < boxes.length; i++) {
      var id = boxes[i].dataset.rig;
      if (seen[id]) continue;
      seen[id] = true;
      if (!force && Date.now() - (fetched[id] || 0) < (win === '24h' ? 60e3 : 15e3)) continue;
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

  // --- The whole picture.
  function render(v) {
    summary(v);
    grid.textContent = '';
    (v.rigs || []).forEach(function (rig) {
      (rig.devices || []).forEach(function (d) { grid.appendChild(card(d, rig)); });
    });
    if (!grid.children.length) grid.appendChild(el('p', 'muted', 'No devices yet.'));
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

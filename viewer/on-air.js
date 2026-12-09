// On air: the station's live page of every device, one tile each, readable
// at a glance: a big ✓ or ✕, the host, and the reason when something's
// wrong. A tile opens to its checks, today's counts and the host. It
// listens to /v1/on-air/events, which sends the whole picture whenever it
// changes; times come as timestamps and the page counts the seconds.
(function () {
  'use strict';
  var grid = document.getElementById('onairRigs');
  var summaryEl = document.getElementById('onairSummary');
  if (!grid || !summaryEl) return;

  var MARK = {on_air: '✓', dead_air: '✕', off_air: '✕', asleep: '☾', no_report: '?'};
  var open = {}; // tiles the person opened stay open across updates
  var toggle = document.getElementById('onairToggle');
  // Expand all is remembered on this browser; single tiles for this visit.
  var all = false;
  try { all = localStorage.getItem('onair-expanded') === '1'; } catch (e) { /* private mode */ }
  function showToggle() {
    if (!toggle) return;
    toggle.textContent = all ? 'Collapse all' : 'Expand all';
    toggle.setAttribute('aria-pressed', String(all));
  }
  if (toggle) {
    toggle.addEventListener('click', function () {
      all = !all;
      open = {};
      try { localStorage.setItem('onair-expanded', all ? '1' : '0'); } catch (e) { /* private mode */ }
      var tiles = grid.querySelectorAll('details.onair-tile');
      for (var i = 0; i < tiles.length; i++) tiles[i].open = all;
      showToggle();
      if (all) refreshCharts(false);
    });
  }
  showToggle();

  // Charts: an opened tile shows its rig's numbers over the last hour or
  // day, fetched from /v1/on-air/history and kept here between redraws.
  var win = '1h';
  try { win = localStorage.getItem('onair-window') === '24h' ? '24h' : '1h'; } catch (e) { /* private mode */ }
  var hist = {};    // rig id -> the last answer for win
  var fetched = {}; // rig id -> when
  var winBtns = document.querySelectorAll('.onair-window button');
  function showWin() {
    for (var i = 0; i < winBtns.length; i++) winBtns[i].setAttribute('aria-pressed', String(winBtns[i].dataset.window === win));
  }
  for (var wi = 0; wi < winBtns.length; wi++) {
    winBtns[wi].addEventListener('click', function () {
      win = this.dataset.window;
      try { localStorage.setItem('onair-window', win); } catch (e) { /* private mode */ }
      hist = {}; fetched = {};
      showWin();
      refreshCharts(true);
    });
  }
  showWin();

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
    var els = grid.querySelectorAll('.ago');
    for (var i = 0; i < els.length; i++) {
      var t = Date.parse(els[i].dataset.t);
      if (!isNaN(t)) els[i].textContent = els[i].dataset.before + span((now - t) / 1000) + els[i].dataset.after;
    }
  }

  // The reason in a few words: the first failing check, else the state.
  function reason(d, rig) {
    if (d.state === 'off_air') return 'host offline';
    if (d.state === 'no_report') return 'no report';
    if (d.state === 'asleep') return 'asleep';
    if (d.state !== 'dead_air') return '';
    var bad = (d.checks || []).filter(function (c) { return !c.ok; })[0];
    if (!bad) return 'not usable';
    var words = {USB: 'off USB', Audio: 'no audio', Video: 'no video'};
    return words[bad.name] || (bad.name + ' failing');
  }

  function tile(d, rig) {
    var cls = d.state.replace('_', '-');
    var t = el('details', 'onair-tile ' + cls);
    t.open = d.id in open ? open[d.id] : all;
    t.addEventListener('toggle', function () { open[d.id] = t.open; });
    var s = el('summary');
    var mark = el('span', 'mark', MARK[d.state] || '?');
    mark.setAttribute('aria-label', d.state.replace('_', ' '));
    s.appendChild(mark);
    s.appendChild(el('span', 'host', rig.name));
    s.appendChild(el('span', 'dev', d.name));
    var why = reason(d, rig);
    var w = el('span', 'why' + (d.state === 'dead_air' || d.state === 'off_air' ? '' : ' calm'), why);
    if (why && d.since) w.appendChild(since(d.since, ' · ', ''));
    s.appendChild(w);
    if (d.checks && d.checks.length) {
      var row = el('span', 'checks');
      d.checks.forEach(function (c) {
        var chip = el('span', 'chk' + (c.ok ? ' ok' : ' bad'));
        chip.appendChild(document.createTextNode(c.name + ' '));
        chip.appendChild(el('b', null, c.ok ? '✓' : '✕'));
        if (c.detail) chip.title = c.name + ': ' + c.detail;
        row.appendChild(chip);
      });
      s.appendChild(row);
    }
    if (d.state !== 'off_air' && d.state !== 'no_report') {
      if (d.last_issue && d.last_issue_at) {
        var li = el('span', 'last' + (Date.now() - Date.parse(d.last_issue_at) < 3600e3 ? ' recent' : ''), 'last issue: ' + d.last_issue);
        li.appendChild(since(d.last_issue_at, ' · ', ' ago'));
        s.appendChild(li);
      } else {
        s.appendChild(el('span', 'last', 'no issues logged'));
      }
    }
    if (d.holder) s.appendChild(el('span', 'inuse', 'in use · ' + d.holder));
    t.appendChild(s);

    var more = el('div', 'more');
    if (d.note) more.appendChild(el('p', null, d.note));
    var charts = el('div', 'charts');
    charts.dataset.rig = rig.id;
    more.appendChild(charts);
    if (hist[rig.id]) drawCharts(charts, hist[rig.id]);
    t.addEventListener('toggle', function () { if (t.open) refreshCharts(false); });
    var today = (d.counts || []).filter(function (c) { return c.n > 0; });
    more.appendChild(el('p', null, today.length ? 'Today: ' + today.map(function (c) { return c.name + ' ' + c.n; }).join(', ') : 'Nothing today.'));
    if (d.holder) {
      var h = el('p', null, 'In use by ' + d.holder);
      if (d.held) h.appendChild(since(d.held, ' for ', ''));
      more.appendChild(h);
    }
    var host = [];
    if (rig.host) {
      if (rig.host.temp_c) host.push(Math.round(rig.host.temp_c) + ' °C');
      if (rig.host.throttled) host.push(rig.host.throttled);
      if (rig.host.uptime_s) host.push('up ' + span(rig.host.uptime_s));
      if (rig.host.os) host.push(rig.host.os);
    }
    if (rig.version) host.push('Roadie ' + rig.version);
    var hp = el('p', 'mono', host.join(' · '));
    if (rig.reported) hp.appendChild(since(rig.reported, (host.length ? ' · ' : '') + 'reported ', ' ago'));
    more.appendChild(hp);
    var a = el('a', null, d.title && d.title !== d.name ? 'Watch ' + d.title : 'Watch');
    a.href = '/devices/' + d.id + '/view';
    more.appendChild(el('p')).appendChild(a);
    t.appendChild(more);
    return t;
  }

  var SVGNS = 'http://www.w3.org/2000/svg';
  function svg(tag, attrs) {
    var e = document.createElementNS(SVGNS, tag);
    for (var k in attrs) e.setAttribute(k, attrs[k]);
    return e;
  }
  function fmt(v) {
    if (v == null) return '–';
    return Math.abs(v) >= 100 ? String(Math.round(v)) : String(Math.round(v * 10) / 10);
  }

  // One sparkline: the metric's name and latest value, then its line over
  // the window, with the rig's issues as red ticks along the bottom.
  function sparkline(m, h) {
    var W = 200, H = 30;
    var box = el('div', 'spark');
    var vals = m.values || [];
    var last = null, lo = Infinity, hi = -Infinity;
    vals.forEach(function (v) {
      if (v == null) return;
      last = v; lo = Math.min(lo, v); hi = Math.max(hi, v);
    });
    var head = el('div', 'sparkhead');
    head.appendChild(el('span', 'sname', m.name));
    head.appendChild(el('span', 'sval', fmt(last) + (m.unit ? ' ' + m.unit : '')));
    box.appendChild(head);
    var s = svg('svg', {viewBox: '0 0 ' + W + ' ' + H, preserveAspectRatio: 'none', 'aria-hidden': 'true'});
    if (lo === Infinity) {
      box.appendChild(s);
      return box;
    }
    if (lo > 0 && /KB\/s|\/min|sessions/.test(m.unit + ' ' + m.name)) lo = 0; // rates from zero
    var span = hi - lo || 1;
    var n = vals.length, d = '', pen = false;
    vals.forEach(function (v, i) {
      if (v == null) { pen = false; return; }
      var x = n > 1 ? (i / (n - 1)) * W : W / 2, y = H - 2 - ((v - lo) / span) * (H - 4);
      d += (pen ? 'L' : 'M') + x.toFixed(1) + ' ' + y.toFixed(1);
      pen = true;
    });
    s.appendChild(svg('path', {d: d, class: 'sline', fill: 'none', 'vector-effect': 'non-scaling-stroke'}));
    var total = n * h.step_s;
    (h.issues || []).forEach(function (t) {
      var x = ((t - h.start) / total) * W;
      if (x >= 0 && x <= W) s.appendChild(svg('line', {x1: x, x2: x, y1: H - 6, y2: H, class: 'sissue', 'vector-effect': 'non-scaling-stroke'}));
    });
    box.appendChild(s);
    box.title = m.name + ': ' + fmt(lo) + '–' + fmt(hi) + (m.unit ? ' ' + m.unit : '') + ' over the last ' + (h.window === '24h' ? 'day' : 'hour');
    return box;
  }

  function drawCharts(into, h) {
    into.textContent = '';
    var ms = (h.metrics || []).filter(function (m) { return (m.values || []).some(function (v) { return v != null; }); });
    if (!ms.length) {
      into.appendChild(el('p', 'muted', 'No numbers yet: charts fill in as the rig reports.'));
      return;
    }
    ms.forEach(function (m) { into.appendChild(sparkline(m, h)); });
    if (h.issues && h.issues.length) into.appendChild(el('p', 'sissues', h.issues.length + (h.issues.length === 1 ? ' issue' : ' issues') + ' in this window (red ticks)'));
  }

  // Fetch the charts of every opened tile's rig, at most every 15 s for the
  // hour and every minute for the day, unless forced.
  function refreshCharts(force) {
    var tiles = grid.querySelectorAll('details.onair-tile[open] .charts');
    var seen = {};
    for (var i = 0; i < tiles.length; i++) {
      var id = tiles[i].dataset.rig;
      if (seen[id]) continue;
      seen[id] = true;
      var age = Date.now() - (fetched[id] || 0);
      if (!force && age < (win === '24h' ? 60e3 : 15e3)) continue;
      fetched[id] = Date.now();
      (function (id, w) {
        fetch('/v1/on-air/history?rig=' + encodeURIComponent(id) + '&window=' + w, {credentials: 'same-origin'})
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (h) {
            if (!h || w !== win) return;
            hist[id] = h;
            var boxes = grid.querySelectorAll('.charts');
            for (var j = 0; j < boxes.length; j++) if (boxes[j].dataset.rig === id) drawCharts(boxes[j], h);
          })
          .catch(function () { /* next round */ });
      })(id, win);
    }
  }
  setInterval(function () { refreshCharts(false); }, 5000);

  function render(v) {
    var c = v.counts || {};
    var good = c.on_air || 0, bad = (c.dead_air || 0) + (c.off_air || 0), other = (c.asleep || 0) + (c.no_report || 0);
    summaryEl.textContent = '';
    function part(n, cls, label) {
      var p = el('span', cls);
      p.appendChild(el('span', 'n', String(n)));
      p.appendChild(document.createTextNode(label));
      summaryEl.appendChild(p);
    }
    part(good, 'ok', '✓ on air');
    if (bad) part(bad, 'bad', '✕ need attention');
    if (other) part(other, 'other', 'asleep or not reporting');
    grid.textContent = '';
    (v.rigs || []).forEach(function (rig) {
      (rig.devices || []).forEach(function (d) { grid.appendChild(tile(d, rig)); });
    });
    if (!grid.children.length) grid.appendChild(el('p', 'muted', 'No devices yet.'));
    document.title = (bad ? '(' + bad + ') ' : '') + document.title.replace(/^\(\d+\) /, '');
    tick();
    refreshCharts(false);
  }

  var es = new EventSource('/v1/on-air/events');
  es.onmessage = function (e) {
    try { render(JSON.parse(e.data)); } catch (err) { /* a bad frame: keep the last picture */ }
  };
  es.onerror = function () {
    if (!summaryEl.querySelector('.reconnecting')) summaryEl.appendChild(el('span', 'other reconnecting', 'reconnecting…'));
  };
  setInterval(tick, 1000);
})();

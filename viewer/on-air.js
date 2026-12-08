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
    });
  }
  showToggle();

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

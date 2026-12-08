// On air: the station's live page of every rig and device. It listens to
// /v1/on-air/events, which sends the whole picture whenever it changes,
// and redraws. Times are sent as timestamps; the page counts the seconds
// itself, so the stream stays quiet while nothing changes.
(function () {
  'use strict';
  var rigsEl = document.getElementById('onairRigs');
  var summaryEl = document.getElementById('onairSummary');
  if (!rigsEl || !summaryEl) return;

  var STATES = {
    off_air: 'Off air',
    dead_air: 'Dead air',
    no_report: 'No report',
    asleep: 'Asleep',
    on_air: 'On air'
  };
  var ORDER = ['off_air', 'dead_air', 'no_report', 'asleep', 'on_air'];

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  // A live "how long ago": the element keeps its timestamp and tick()
  // rewrites it every second.
  function ago(iso, prefix, suffix) {
    var e = el('span', 'ago');
    e.dataset.t = iso;
    e.dataset.prefix = prefix || '';
    e.dataset.suffix = suffix || '';
    return e;
  }
  function span(seconds) {
    if (seconds < 0) seconds = 0;
    if (seconds < 60) return Math.floor(seconds) + 's';
    if (seconds < 3600) return Math.floor(seconds / 60) + 'm';
    if (seconds < 86400) {
      var h = Math.floor(seconds / 3600), m = Math.floor((seconds % 3600) / 60);
      return h + 'h' + (m ? ' ' + m + 'm' : '');
    }
    return Math.floor(seconds / 86400) + 'd ' + Math.floor((seconds % 86400) / 3600) + 'h';
  }
  function tick() {
    var now = Date.now();
    var els = document.querySelectorAll('.ago');
    for (var i = 0; i < els.length; i++) {
      var t = Date.parse(els[i].dataset.t);
      if (isNaN(t)) continue;
      els[i].textContent = els[i].dataset.prefix + span((now - t) / 1000) + els[i].dataset.suffix;
    }
  }

  function badge(state) {
    return el('span', 'state ' + state.replace('_', '-'), STATES[state] || state);
  }

  function hostLine(rig) {
    var p = el('p', 'sub hostline');
    var bits = [];
    var h = rig.host;
    if (h) {
      if (h.temp_c) bits.push(h.temp_c.toFixed(0) + ' °C');
      if (h.throttled) bits.push('throttled: ' + h.throttled);
      if (h.uptime_s) bits.push('up ' + span(h.uptime_s));
      if (h.os) bits.push(h.os);
    }
    if (rig.version) bits.push('Roadie ' + rig.version);
    p.textContent = bits.join(' · ');
    if (rig.reported) {
      if (bits.length) p.appendChild(document.createTextNode(' · '));
      p.appendChild(ago(rig.reported, 'reported ', ' ago'));
    }
    if (h && h.throttled) p.classList.add('warn');
    return p;
  }

  function deviceRow(d) {
    var row = el('div', 'onair-dev ' + d.state.replace('_', '-'));
    var head = el('div', 'devhead');
    head.appendChild(badge(d.state));
    var a = el('a', 'devname', d.title || d.name);
    a.href = '/devices/' + d.id + '/view';
    head.appendChild(a);
    if (d.since && d.state !== 'on_air') head.appendChild(ago(d.since, 'for ', ''));
    if (d.holder) {
      var held = el('span', 'held', 'in use by ' + d.holder);
      if (d.held) held.appendChild(ago(d.held, ' for ', ''));
      head.appendChild(held);
    }
    row.appendChild(head);
    if (d.note) row.appendChild(el('p', 'note', d.note));
    if ((d.checks && d.checks.length) || (d.counts && d.counts.length)) {
      var line = el('div', 'chips');
      (d.checks || []).forEach(function (c) {
        var chip = el('span', 'chip ' + (c.ok ? 'ok' : 'bad'), (c.ok ? '✓ ' : '✕ ') + c.name);
        if (c.detail) chip.title = c.detail;
        line.appendChild(chip);
      });
      var today = (d.counts || []).filter(function (c) { return c.n > 0; });
      if (today.length) {
        line.appendChild(el('span', 'today', 'today: ' + today.map(function (c) { return c.name + ' ' + c.n; }).join(' · ')));
      }
      row.appendChild(line);
    }
    return row;
  }

  function rigCard(rig) {
    var card = el('section', 'card onair-rig' + (rig.online ? '' : ' offline'));
    var head = el('div', 'righead');
    var dot = el('span', 'dot' + (rig.online ? ' on' : ''));
    head.appendChild(dot);
    head.appendChild(el('h3', null, rig.name));
    head.appendChild(el('span', 'sub', rig.id));
    card.appendChild(head);
    card.appendChild(hostLine(rig));
    if (!rig.devices || !rig.devices.length) {
      card.appendChild(el('p', 'muted', rig.online ? 'No devices announced.' : 'Offline, no devices announced.'));
    }
    (rig.devices || []).forEach(function (d) { card.appendChild(deviceRow(d)); });
    return card;
  }

  function render(v) {
    summaryEl.textContent = '';
    var counts = v.counts || {};
    var total = 0;
    ORDER.forEach(function (s) {
      var n = counts[s] || 0;
      total += n;
      if (!n) return;
      var pill = badge(s);
      pill.textContent = n + ' ' + (STATES[s] || s).toLowerCase();
      summaryEl.appendChild(pill);
    });
    if (!total) summaryEl.appendChild(el('span', 'muted', 'No devices yet.'));
    rigsEl.textContent = '';
    (v.rigs || []).forEach(function (r) { rigsEl.appendChild(rigCard(r)); });
    var bad = (counts.off_air || 0) + (counts.dead_air || 0);
    document.title = (bad ? '(' + bad + ') ' : '') + document.title.replace(/^\(\d+\) /, '');
    tick();
  }

  function connect() {
    var es = new EventSource('/v1/on-air/events');
    es.onmessage = function (e) {
      try { render(JSON.parse(e.data)); } catch (err) { /* a bad frame: keep the last picture */ }
    };
    es.onerror = function () {
      // EventSource reconnects by itself; say so meanwhile.
      if (!summaryEl.querySelector('.reconnecting')) {
        summaryEl.appendChild(el('span', 'muted reconnecting', ' Reconnecting…'));
      }
    };
  }

  connect();
  setInterval(tick, 1000);
})();

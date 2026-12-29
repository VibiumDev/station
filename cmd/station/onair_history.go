package main

import (
	"context"
	"math"
	"net/http"
	"slices"
	"sync"
	"time"

	"github.com/VibiumDev/station"
)

// On air's charts: every onAirSample the station records each online rig's
// numbers, what the rig reports (temperature, its own metrics) and what the
// station measures itself (traffic, round trip, API calls, BiDi sessions),
// at two resolutions kept in memory: the last hour at 5 seconds and the
// last day at a minute. Nothing more is asked of the rig.

const onAirSample = 5 * time.Second

type onAirHistory struct {
	mu     sync.Mutex
	rigs   map[string]*rigHistory
	pruned time.Time // when the database was last cleared of old samples
}

type rigHistory struct {
	hour, day *ring
	units     map[string]string
	order     []string // metric names in display order, as first seen
	issues    []int64  // unix seconds of the rig's issues, the last day's
	lastIssue time.Time
	// the previous counters, for rates
	prevIn, prevOut, prevCalls uint64
	prevAt                     time.Time
	// the minute being averaged for the day ring
	minute int64
	sum    map[string]float64
	n      map[string]int
	// the slot being gathered for the database (onair_store.go)
	slot slotSum
}

// ring keeps one value per metric per slot of step seconds, size slots.
type ring struct {
	step, size int64
	stamp      []int64
	vals       map[string][]float64
}

func newRing(step time.Duration, size int) *ring {
	return &ring{step: int64(step / time.Second), size: int64(size), stamp: make([]int64, size), vals: map[string][]float64{}}
}

func (r *ring) put(slot int64, m map[string]float64) {
	i := (slot / r.step) % r.size
	r.stamp[i] = slot
	for name, v := range m {
		vs := r.vals[name]
		if vs == nil {
			vs = make([]float64, r.size)
			for j := range vs {
				vs[j] = math.NaN()
			}
			r.vals[name] = vs
		}
		vs[i] = v
	}
	for name, vs := range r.vals {
		if _, ok := m[name]; !ok {
			vs[i] = math.NaN()
		}
	}
}

// series is one metric over the whole ring ending at now, oldest first,
// nil where there's no value.
func (r *ring) series(name string, now int64) (start int64, out []any) {
	last := now - now%r.step
	start = last - (r.size-1)*r.step
	vs := r.vals[name]
	out = make([]any, r.size)
	for k := int64(0); k < r.size; k++ {
		slot := start + k*r.step
		i := (slot / r.step) % r.size
		if vs != nil && r.stamp[i] == slot && !math.IsNaN(vs[i]) {
			out[k] = math.Round(vs[i]*10) / 10
		}
	}
	return start, out
}

func (h *onAirHistory) rig(id string) *rigHistory {
	if h.rigs == nil {
		h.rigs = map[string]*rigHistory{}
	}
	rh := h.rigs[id]
	if rh == nil {
		rh = &rigHistory{hour: newRing(onAirSample, int(time.Hour/onAirSample)), day: newRing(time.Minute, 24*60),
			units: map[string]string{}, sum: map[string]float64{}, n: map[string]int{}}
		h.rigs[id] = rh
	}
	return rh
}

func (rh *rigHistory) metric(name, unit string, v float64, into map[string]float64) {
	if _, ok := rh.units[name]; !ok {
		rh.units[name] = unit
		rh.order = append(rh.order, name)
	}
	into[name] = v
}

// runOnAirHistory samples every rig until ctx ends.
func (s *server) runOnAirHistory(ctx context.Context) {
	t := time.NewTicker(onAirSample)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-t.C:
			s.sampleOnAir(ctx, now)
			s.pruneOnAir(ctx, now)
		}
	}
}

func (s *server) sampleOnAir(ctx context.Context, now time.Time) {
	rigs, err := s.db.Rigs(ctx)
	if err != nil {
		return
	}
	h := &s.onairHistory
	h.mu.Lock()
	defer h.mu.Unlock()
	slot := onAirSlotOf(now)
	for _, rg := range rigs {
		rh := h.rig(rg.ID)
		s.storeOnAir(ctx, rg.ID, rh, slot)
		in, out, rtt, online := s.tunnel.Stats(rg.ID)
		if !online {
			rh.prevAt = time.Time{}
			continue
		}
		m := map[string]float64{}
		rep, ok := s.onair.get(rg.ID)
		current := ok && now.Sub(rep.at) < onAirStale
		if current && rep.status.Host.TempC != 0 {
			rh.metric("Temperature", "°C", rep.status.Host.TempC, m)
		}
		st := s.relay.Stats(rg.ID)
		if !rh.prevAt.IsZero() && in >= rh.prevIn && out >= rh.prevOut {
			secs := now.Sub(rh.prevAt).Seconds()
			rh.metric("Network in", "KB/s", float64(in-rh.prevIn)/1024/secs, m)
			rh.metric("Network out", "KB/s", float64(out-rh.prevOut)/1024/secs, m)
			if st.Calls >= rh.prevCalls {
				rh.metric("API calls", "/min", float64(st.Calls-rh.prevCalls)*60/secs, m)
			}
		}
		rh.prevIn, rh.prevOut, rh.prevCalls, rh.prevAt = in, out, st.Calls, now
		if rtt > 0 {
			rh.metric("Round trip", "ms", float64(rtt)/float64(time.Millisecond), m)
		}
		rh.metric("Vibium sessions", "", float64(st.BiDi), m)
		if current {
			for _, mt := range rep.status.Metrics {
				rh.metric(mt.Name, mt.Unit, mt.Value, m)
			}
			for _, d := range rep.status.Devices {
				if d.LastIssueAt.After(rh.lastIssue) {
					if !rh.lastIssue.IsZero() || now.Sub(d.LastIssueAt) < 24*time.Hour {
						rh.issues = append(rh.issues, d.LastIssueAt.Unix())
					}
					rh.lastIssue = d.LastIssueAt
				}
			}
		}
		for len(rh.issues) > 0 && now.Unix()-rh.issues[0] > 24*3600 {
			rh.issues = rh.issues[1:]
		}
		unix := now.Unix()
		rh.hour.put(unix-unix%int64(onAirSample/time.Second), m)
		// The day: each minute's average.
		minute := unix - unix%60
		if rh.minute != 0 && minute != rh.minute {
			avg := map[string]float64{}
			for name, sum := range rh.sum {
				avg[name] = sum / float64(rh.n[name])
			}
			rh.day.put(rh.minute, avg)
			rh.sum, rh.n = map[string]float64{}, map[string]int{}
		}
		rh.minute = minute
		for name, v := range m {
			rh.sum[name] += v
			rh.n[name]++
		}
		rh.slot.add(slot, m)
	}
}

// onAirChartOrder is how the charts are laid out; metrics a rig adds that
// aren't listed come after, in the order it reported them.
var onAirChartOrder = []string{"Temperature", "CPU", "CPU load", "Memory", "Roadie memory", "Swap", "Storage", "Disk writes", "Video", "Video drops",
	"Uplink in", "Uplink out", "Network in", "Network out", "Round trip", "API calls", "Vibium sessions"}

func chartOrder(seen []string) []string {
	var out []string
	for _, name := range onAirChartOrder {
		if slices.Contains(seen, name) {
			out = append(out, name)
		}
	}
	for _, name := range seen {
		if !slices.Contains(onAirChartOrder, name) {
			out = append(out, name)
		}
	}
	return out
}

// issuesOf is the unix seconds of a rig's issues in the last day.
func (h *onAirHistory) issuesOf(rigID string, now time.Time) []int64 {
	h.mu.Lock()
	defer h.mu.Unlock()
	out := []int64{}
	if rh := h.rigs[rigID]; rh != nil {
		for _, t := range rh.issues {
			if now.Unix()-t <= 24*3600 {
				out = append(out, t)
			}
		}
	}
	return out
}

type onAirSeries struct {
	Name   string `json:"name"`
	Unit   string `json:"unit,omitempty"`
	Values []any  `json:"values"`        // oldest first, one per step, null where unknown
	Max    []any  `json:"max,omitempty"` // each step's peak, in the stored windows
}

// onAirHistoryJSON answers GET /v1/on-air/history: 1h|24h from memory, 7d|30d|90d from the database.
func (s *server) onAirHistoryJSON(w http.ResponseWriter, r *http.Request, p station.Principal) {
	id := r.URL.Query().Get("rig")
	window := r.URL.Query().Get("window")
	if window == "7d" || window == "30d" || window == "90d" {
		s.onAirStoredJSON(w, r, id, window)
		return
	}
	if window != "24h" {
		window = "1h"
	}
	h := &s.onairHistory
	h.mu.Lock()
	defer h.mu.Unlock()
	rh := h.rigs[id]
	if rh == nil {
		apiJSON(w, map[string]any{"rig": id, "window": window, "metrics": []onAirSeries{}, "issues": []int64{}})
		return
	}
	rg := rh.hour
	if window == "24h" {
		rg = rh.day
	}
	now := time.Now().Unix()
	var start int64
	out := []onAirSeries{}
	for _, name := range chartOrder(rh.order) {
		var vals []any
		start, vals = rg.series(name, now)
		out = append(out, onAirSeries{Name: name, Unit: rh.units[name], Values: vals})
	}
	if start == 0 {
		start = now - now%rg.step - (rg.size-1)*rg.step
	}
	issues := []int64{}
	for _, t := range rh.issues {
		if t >= start {
			issues = append(issues, t)
		}
	}
	apiJSON(w, map[string]any{"rig": id, "window": window, "start": start, "step_s": rg.step, "metrics": out, "issues": issues})
}

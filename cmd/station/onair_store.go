package main

import (
	"context"
	"encoding/csv"
	"encoding/json"
	"log"
	"math"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/VibiumDev/station"
	"github.com/VibiumDev/station/sqlite"
)

// Every onAirSlot each rig's numbers go to the database, kept for --on-air-max-age.

const (
	onAirSlot          = 5 * time.Minute
	onAirMaxAgeDefault = 30 * 24 * time.Hour
)

// storedMetric is one metric over one slot, as the database keeps it.
type storedMetric struct {
	Avg  float64 `json:"a"`
	Max  float64 `json:"m"`
	Unit string  `json:"u,omitempty"`
}

// slotSum gathers one rig's samples for the slot being filled.
type slotSum struct {
	slot     int64
	sum, max map[string]float64
	n        map[string]int
}

func (a *slotSum) add(slot int64, m map[string]float64) {
	if a.sum == nil {
		a.sum, a.max, a.n = map[string]float64{}, map[string]float64{}, map[string]int{}
	}
	a.slot = slot
	for name, v := range m {
		if a.n[name] == 0 || v > a.max[name] {
			a.max[name] = v
		}
		a.sum[name] += v
		a.n[name]++
	}
}

// take encodes the slot gathered so far and starts the next; nil when empty.
func (a *slotSum) take(units map[string]string) (slot int64, data []byte) {
	slot = a.slot
	if len(a.n) > 0 {
		out := map[string]storedMetric{}
		for name, n := range a.n {
			out[name] = storedMetric{Avg: round2(a.sum[name] / float64(n)), Max: round2(a.max[name]), Unit: units[name]}
		}
		data, _ = json.Marshal(out)
	}
	*a = slotSum{}
	return slot, data
}

func round1(v float64) float64 { return math.Round(v*10) / 10 }
func round2(v float64) float64 { return math.Round(v*100) / 100 }

func onAirSlotOf(now time.Time) int64 {
	step := int64(onAirSlot / time.Second)
	return now.Unix() - now.Unix()%step
}

// storeOnAir writes a rig's finished slot. The history's lock is held.
func (s *server) storeOnAir(ctx context.Context, rigID string, rh *rigHistory, slot int64) {
	if rh.slot.slot == 0 || rh.slot.slot == slot {
		return
	}
	at, data := rh.slot.take(rh.units)
	if data == nil {
		return
	}
	if err := s.db.PutSample(ctx, rigID, at, data); err != nil {
		log.Printf("on air: keeping %s's numbers: %v", rigID, err)
	}
}

// pruneOnAir drops what is older than --on-air-max-age, at most once an hour.
func (s *server) pruneOnAir(ctx context.Context, now time.Time) {
	if s.onairMaxAge <= 0 {
		return
	}
	h := &s.onairHistory
	h.mu.Lock()
	due := now.Sub(h.pruned) >= time.Hour
	if due {
		h.pruned = now
	}
	h.mu.Unlock()
	if !due {
		return
	}
	if _, err := s.db.PruneSamples(ctx, now.Add(-s.onairMaxAge).Unix()); err != nil {
		log.Printf("on air: dropping old numbers: %v", err)
	}
}

// onAirStored are the windows read from the database, and their chart step.
var onAirStored = map[string]struct{ span, step int64 }{
	"24h": {24 * 3600, 300},
	"7d":  {7 * 24 * 3600, 1800},
	"30d": {30 * 24 * 3600, 7200},
	"90d": {90 * 24 * 3600, 21600},
}

func decodeSample(s sqlite.Sample) map[string]storedMetric {
	var m map[string]storedMetric
	json.Unmarshal(s.Data, &m)
	return m
}

// namesOf is every metric in the samples, in chart order.
func namesOf(decoded []map[string]storedMetric) (names []string, units map[string]string) {
	units = map[string]string{}
	var seen []string
	for _, m := range decoded {
		// A map has no order, so new names go in sorted.
		var fresh []string
		for name, v := range m {
			if _, ok := units[name]; !ok {
				fresh = append(fresh, name)
			}
			if v.Unit != "" || units[name] == "" {
				units[name] = v.Unit
			}
		}
		slices.Sort(fresh)
		seen = append(seen, fresh...)
	}
	return chartOrder(seen), units
}

// onAirStoredJSON answers GET /v1/on-air/history for 7d, 30d and 90d.
func (s *server) onAirStoredJSON(w http.ResponseWriter, r *http.Request, id, window string) {
	win := onAirStored[window]
	now := time.Now().Unix()
	size := win.span / win.step
	start := now - now%win.step - (size-1)*win.step
	rows, err := s.db.Samples(r.Context(), id, start, now+1)
	if err != nil {
		apiError(w, http.StatusInternalServerError, err.Error())
		return
	}
	decoded := make([]map[string]storedMetric, len(rows))
	for i, row := range rows {
		decoded[i] = decodeSample(row)
	}
	names, units := namesOf(decoded)
	type acc struct {
		sum, max float64
		n        int
	}
	buckets := map[string][]acc{}
	for _, name := range names {
		buckets[name] = make([]acc, size)
	}
	for i, row := range rows {
		k := (row.At - start) / win.step
		for name, v := range decoded[i] {
			b := &buckets[name][k]
			if b.n == 0 || v.Max > b.max {
				b.max = v.Max
			}
			b.sum += v.Avg
			b.n++
		}
	}
	out := []onAirSeries{}
	for _, name := range names {
		se := onAirSeries{Name: name, Unit: units[name], Values: make([]any, size), Max: make([]any, size)}
		for k, b := range buckets[name] {
			if b.n > 0 {
				se.Values[k], se.Max[k] = round1(b.sum/float64(b.n)), round1(b.max)
			}
		}
		out = append(out, se)
	}
	issues := []int64{}
	for _, t := range s.onairHistory.issuesOf(id, time.Unix(now, 0)) {
		if t >= start {
			issues = append(issues, t)
		}
	}
	apiJSON(w, map[string]any{"rig": id, "window": window, "start": start, "step_s": win.step, "metrics": out, "issues": issues})
}

// onAirRigsFor is the rig named by ?rig=, else all of them.
func (s *server) onAirRigsFor(w http.ResponseWriter, r *http.Request) ([]station.Rig, bool) {
	rigs, err := s.db.Rigs(r.Context())
	if err != nil {
		apiError(w, http.StatusInternalServerError, err.Error())
		return nil, false
	}
	id := r.URL.Query().Get("rig")
	if id == "" {
		return rigs, true
	}
	for _, rg := range rigs {
		if rg.ID == id {
			return []station.Rig{rg}, true
		}
	}
	apiError(w, http.StatusNotFound, "no such rig")
	return nil, false
}

// onAirWindow reads ?window= for the stored numbers; 7d by default.
func onAirWindow(w http.ResponseWriter, r *http.Request) (string, int64, bool) {
	window := r.URL.Query().Get("window")
	if window == "" {
		window = "7d"
	}
	win, ok := onAirStored[window]
	if !ok {
		apiError(w, http.StatusBadRequest, "window is 24h, 7d, 30d or 90d")
		return "", 0, false
	}
	return window, win.span, true
}

type onAirStat struct {
	Name   string    `json:"name"`
	Unit   string    `json:"unit,omitempty"`
	Mean   float64   `json:"mean"`
	P95    float64   `json:"p95"`
	Peak   float64   `json:"peak"`
	PeakAt time.Time `json:"peak_at"`
	Low    float64   `json:"low"`
	Last   float64   `json:"last"`
	N      int       `json:"samples"`
}

// onAirGap is a stretch a rig stored nothing for.
type onAirGap struct {
	From    time.Time `json:"from"`
	To      time.Time `json:"to"`
	Minutes int64     `json:"minutes"`
}

// onAirGapSlots is how many slots in a row must be missing to count as a gap.
const onAirGapSlots = 2

const onAirMaxGaps = 100

// onAirGaps is where a rig's samples stop for a while, up to now.
func onAirGaps(rows []sqlite.Sample, now int64) []onAirGap {
	step := int64(onAirSlot / time.Second)
	gaps := []onAirGap{}
	add := func(from, to int64) {
		if to-from >= onAirGapSlots*step && len(gaps) < onAirMaxGaps {
			gaps = append(gaps, onAirGap{From: time.Unix(from, 0).UTC(), To: time.Unix(to, 0).UTC(), Minutes: (to - from) / 60})
		}
	}
	for i := 1; i < len(rows); i++ {
		add(rows[i-1].At+step, rows[i].At)
	}
	if n := len(rows); n > 0 {
		// The slot being filled now is not stored yet.
		add(rows[n-1].At+step, now-now%step)
	}
	return gaps
}

// onAirSummaryLegend says what the summary's numbers are, for agents.
var onAirSummaryLegend = map[string]string{
	"samples": "stored 5-minute slots in the window; a rig's count against expected shows how much of the window it reported for",
	"mean":    "the average of the slots' averages",
	"p95":     "95% of the slots' averages are at or below this",
	"peak":    "the highest single reading in the window (readings are taken every 5 s); peak_at is the start of the 5-minute slot it fell in",
	"low":     "the lowest slot average",
	"last":    "the newest slot's average",
	"first":   "the start of the rig's oldest stored slot in the window",
	"gaps":    "stretches of 10 minutes or more with nothing stored: the rig was offline or not reporting, or the station was down",
	"metrics": "named by the rig; the station measures Network in, Network out, Round trip, API calls and Vibium sessions itself",
	"fleet":   "per metric: the highest peak of any rig, the rig it came from, and the mean of the rigs' means",
}

type onAirFleetStat struct {
	Name    string  `json:"name"`
	Unit    string  `json:"unit,omitempty"`
	Mean    float64 `json:"mean"`
	Peak    float64 `json:"peak"`
	PeakRig string  `json:"peak_rig"`
	Rigs    int     `json:"rigs"`
}

type onAirSummaryRig struct {
	ID      string      `json:"id"`
	Name    string      `json:"name"`
	Online  bool        `json:"online"`
	Samples int         `json:"samples"`
	First   *time.Time  `json:"first,omitempty"`
	Last    *time.Time  `json:"last,omitempty"`
	Gaps    []onAirGap  `json:"gaps"`
	Metrics []onAirStat `json:"metrics"`
}

type onAirSummaryView struct {
	Window   string            `json:"window"`
	From     time.Time         `json:"from"`
	To       time.Time         `json:"to"`
	StepS    int64             `json:"step_s"`
	Expected int64             `json:"expected"`
	MaxAgeS  int64             `json:"max_age_s"` // how long samples are kept; 0 for ever
	Rigs     []onAirSummaryRig `json:"rigs"`
	Fleet    []onAirFleetStat  `json:"fleet"`
	Legend   map[string]string `json:"legend"`
}

// onAirSummaryCache keeps each summary until the next slot is stored.
type onAirSummaryCache struct {
	mu    sync.Mutex
	slot  int64
	views map[string]onAirSummaryView
}

// onAirSummaryJSON answers GET /v1/on-air/summary?window=24h|7d|30d|90d[&rig=].
func (s *server) onAirSummaryJSON(w http.ResponseWriter, r *http.Request, p station.Principal) {
	window, span, ok := onAirWindow(w, r)
	if !ok {
		return
	}
	rigs, ok := s.onAirRigsFor(w, r)
	if !ok {
		return
	}
	now := time.Now()
	key := window
	for _, rg := range rigs {
		key += "|" + rg.ID + ":" + rg.Name
	}
	c := &s.onairSummaries
	c.mu.Lock()
	if slot := onAirSlotOf(now); c.slot != slot {
		c.slot, c.views = slot, map[string]onAirSummaryView{}
	}
	v, hit := c.views[key]
	c.mu.Unlock()
	if !hit {
		var err error
		if v, err = s.onAirSummarize(r.Context(), window, span, rigs, now.Unix()); err != nil {
			apiError(w, http.StatusInternalServerError, err.Error())
			return
		}
		c.mu.Lock()
		if c.slot == onAirSlotOf(now) {
			c.views[key] = v
		}
		c.mu.Unlock()
	}
	// Who is online changes by the second, so it is never cached.
	isOnline := s.tunnel.IsOnline
	if s.onair.online != nil {
		isOnline = s.onair.online
	}
	v.Rigs = slices.Clone(v.Rigs)
	for i := range v.Rigs {
		v.Rigs[i].Online = isOnline(v.Rigs[i].ID)
	}
	apiJSON(w, v)
}

// onAirSummarize works out what each rig's stored numbers came to.
func (s *server) onAirSummarize(ctx context.Context, window string, span int64, rigs []station.Rig, now int64) (onAirSummaryView, error) {
	step := int64(onAirSlot / time.Second)
	from := now - span
	kept := span
	if age := int64(s.onairMaxAge / time.Second); age > 0 && age < kept {
		kept = age
	}
	view := onAirSummaryView{Window: window, From: time.Unix(from, 0).UTC(), To: time.Unix(now, 0).UTC(), StepS: step, Expected: kept / step,
		MaxAgeS: int64(s.onairMaxAge / time.Second), Rigs: []onAirSummaryRig{}, Fleet: []onAirFleetStat{}, Legend: onAirSummaryLegend}
	fleet := map[string]*onAirFleetStat{}
	var fleetSeen []string
	for _, rg := range rigs {
		rows, err := s.db.Samples(ctx, rg.ID, from, now+1)
		if err != nil {
			return view, err
		}
		decoded := make([]map[string]storedMetric, len(rows))
		for i, row := range rows {
			decoded[i] = decodeSample(row)
		}
		names, units := namesOf(decoded)
		stats := map[string]*onAirStat{}
		avgs := map[string][]float64{}
		for i, m := range decoded {
			at := time.Unix(rows[i].At, 0).UTC()
			for name, v := range m {
				st := stats[name]
				if st == nil {
					st = &onAirStat{Name: name, Unit: units[name], Peak: v.Max, PeakAt: at, Low: v.Avg}
					stats[name] = st
				}
				if v.Max > st.Peak {
					st.Peak, st.PeakAt = v.Max, at
				}
				st.Low, st.Last = math.Min(st.Low, v.Avg), v.Avg
				avgs[name] = append(avgs[name], v.Avg)
				st.N++
			}
		}
		ro := onAirSummaryRig{ID: rg.ID, Name: rg.Name, Samples: len(rows), Gaps: onAirGaps(rows, now), Metrics: []onAirStat{}}
		if len(rows) > 0 {
			first, last := time.Unix(rows[0].At, 0).UTC(), time.Unix(rows[len(rows)-1].At, 0).UTC()
			ro.First, ro.Last = &first, &last
		}
		for _, name := range names {
			st := stats[name]
			vs := avgs[name]
			var sum float64
			for _, v := range vs {
				sum += v
			}
			slices.Sort(vs)
			st.Mean = round1(sum / float64(st.N))
			st.P95 = round1(vs[(len(vs)*95+99)/100-1])
			st.Peak, st.Low, st.Last = round1(st.Peak), round1(st.Low), round1(st.Last)
			ro.Metrics = append(ro.Metrics, *st)
			f := fleet[name]
			if f == nil {
				f = &onAirFleetStat{Name: name, Unit: st.Unit, Peak: st.Peak, PeakRig: rg.Name}
				fleet[name] = f
				fleetSeen = append(fleetSeen, name)
			}
			if st.Peak > f.Peak {
				f.Peak, f.PeakRig = st.Peak, rg.Name
			}
			f.Mean += st.Mean
			f.Rigs++
		}
		view.Rigs = append(view.Rigs, ro)
	}
	for _, name := range chartOrder(fleetSeen) {
		f := fleet[name]
		f.Mean = round1(f.Mean / float64(f.Rigs))
		view.Fleet = append(view.Fleet, *f)
	}
	return view, nil
}

// onAirSamples answers GET /v1/on-air/samples?window=24h|7d|30d|90d[&rig=][&format=csv].
func (s *server) onAirSamples(w http.ResponseWriter, r *http.Request, p station.Principal) {
	window, span, ok := onAirWindow(w, r)
	if !ok {
		return
	}
	rigs, ok := s.onAirRigsFor(w, r)
	if !ok {
		return
	}
	format := r.URL.Query().Get("format")
	if format != "" && format != "json" && format != "csv" {
		apiError(w, http.StatusBadRequest, "format is json or csv")
		return
	}
	now := time.Now().Unix()
	from := now - span
	type sampleOut struct {
		At      time.Time                 `json:"at"`
		Metrics map[string]map[string]any `json:"metrics"`
	}
	type rigOut struct {
		ID      string      `json:"id"`
		Name    string      `json:"name"`
		Samples []sampleOut `json:"samples"`
	}
	var cw *csv.Writer
	if format == "csv" {
		w.Header().Set("Content-Type", "text/csv; charset=utf-8")
		w.Header().Set("Content-Disposition", `attachment; filename="on-air-`+window+`.csv"`)
		cw = csv.NewWriter(w)
		cw.Write([]string{"time", "rig_id", "rig", "metric", "unit", "avg", "max"})
	}
	out := []rigOut{}
	for _, rg := range rigs {
		rows, err := s.db.Samples(r.Context(), rg.ID, from, now+1)
		if err != nil {
			if cw == nil {
				apiError(w, http.StatusInternalServerError, err.Error())
			}
			return
		}
		ro := rigOut{ID: rg.ID, Name: rg.Name, Samples: []sampleOut{}}
		for _, row := range rows {
			m := decodeSample(row)
			at := time.Unix(row.At, 0).UTC()
			if cw == nil {
				so := sampleOut{At: at, Metrics: map[string]map[string]any{}}
				for name, v := range m {
					so.Metrics[name] = map[string]any{"avg": v.Avg, "max": v.Max, "unit": v.Unit}
				}
				ro.Samples = append(ro.Samples, so)
				continue
			}
			names, _ := namesOf([]map[string]storedMetric{m})
			for _, name := range names {
				v := m[name]
				cw.Write([]string{at.Format(time.RFC3339), rg.ID, csvText(rg.Name), csvText(name), csvText(v.Unit),
					strconv.FormatFloat(v.Avg, 'f', -1, 64), strconv.FormatFloat(v.Max, 'f', -1, 64)})
			}
		}
		out = append(out, ro)
	}
	if cw != nil {
		cw.Flush()
		return
	}
	apiJSON(w, map[string]any{"window": window, "from": time.Unix(from, 0).UTC(), "to": time.Unix(now, 0).UTC(), "step_s": int64(onAirSlot / time.Second), "rigs": out})
}

// csvText keeps a spreadsheet from running a name a rig chose as a formula.
func csvText(s string) string {
	if s != "" && strings.ContainsRune("=+-@\t\r", rune(s[0])) {
		return "'" + s
	}
	return s
}

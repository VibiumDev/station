package main

import (
	"encoding/csv"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestOnAirSlotIsStored(t *testing.T) {
	f := newFullStation(t)
	rh := f.s.onairHistory.rig("rig_a")
	rh.units["Memory"], rh.units["CPU"] = "MB", "%"
	f.s.storeOnAir(f.ctx, "rig_a", rh, 600) // nothing gathered: nothing kept
	rh.slot.add(600, map[string]float64{"Memory": 1000, "CPU": 10})
	rh.slot.add(600, map[string]float64{"Memory": 1500})
	rh.slot.add(600, map[string]float64{"Memory": 1100, "CPU": 30})
	f.s.storeOnAir(f.ctx, "rig_a", rh, 600) // the slot isn't over
	if rows, _ := f.db.Samples(f.ctx, "rig_a", 0, 9999); len(rows) != 0 {
		t.Fatalf("kept before the slot ended: %+v", rows)
	}
	f.s.storeOnAir(f.ctx, "rig_a", rh, 900)
	rows, err := f.db.Samples(f.ctx, "rig_a", 0, 9999)
	if err != nil || len(rows) != 1 || rows[0].At != 600 {
		t.Fatalf("rows: %+v %v", rows, err)
	}
	m := decodeSample(rows[0])
	if got := m["Memory"]; got.Avg != 1200 || got.Max != 1500 || got.Unit != "MB" {
		t.Errorf("Memory: %+v, want avg 1200 max 1500 MB", got)
	}
	if got := m["CPU"]; got.Avg != 20 || got.Max != 30 {
		t.Errorf("CPU: %+v, want avg 20 max 30 (the sample without it doesn't count)", got)
	}
	if rh.slot.slot != 0 || len(rh.slot.n) != 0 {
		t.Errorf("the next slot didn't start empty: %+v", rh.slot)
	}
}

func TestOnAirStoredEndpoints(t *testing.T) {
	f := newFullStation(t)
	get := func(who, path string) (int, string, http.Header) {
		ck, _ := f.session(f.users[who].ID, stageSignedIn)
		r := httptest.NewRequest("GET", path, nil)
		r.AddCookie(ck)
		w := httptest.NewRecorder()
		f.h.ServeHTTP(w, r)
		return w.Code, w.Body.String(), w.Result().Header
	}
	now := time.Now().Unix()
	slot := now - now%300
	put := func(rig string, at int64, data string) {
		t.Helper()
		if err := f.db.PutSample(f.ctx, rig, at, []byte(data)); err != nil {
			t.Fatal(err)
		}
	}
	// Two slots an hour ago in one step, one two days back, one too old.
	base := slot - slot%1800 - 3600
	put("rig_a", base, `{"Memory":{"a":1000,"m":1200,"u":"MB"},"=evil":{"a":1,"m":1}}`)
	put("rig_a", base+300, `{"Memory":{"a":2000,"m":2600,"u":"MB"}}`)
	put("rig_a", slot-2*86400, `{"Memory":{"a":500,"m":600,"u":"MB"}}`)
	put("rig_a", slot-40*86400, `{"Memory":{"a":9000,"m":9000,"u":"MB"}}`)
	put("rig_b", base, `{"Memory":{"a":3000,"m":3100,"u":"MB"}}`)

	// The 7-day chart: steps of half an hour, the average and the peak.
	code, body, _ := get("admin", "/v1/on-air/history?rig=rig_a&window=7d")
	var h struct {
		Start   int64 `json:"start"`
		Step    int64 `json:"step_s"`
		Metrics []struct {
			Name, Unit string
			Values     []*float64
			Max        []*float64
		}
	}
	if err := json.Unmarshal([]byte(body), &h); code != http.StatusOK || err != nil {
		t.Fatalf("7d: %d %v %s", code, err, body)
	}
	if h.Step != 1800 || len(h.Metrics) != 2 || h.Metrics[0].Name != "Memory" || h.Metrics[0].Unit != "MB" || len(h.Metrics[0].Values) != 7*48 {
		t.Fatalf("7d shape: step %d, %d metrics, %s", h.Step, len(h.Metrics), body[:min(len(body), 200)])
	}
	k := (base - h.Start) / h.Step
	if v, m := h.Metrics[0].Values[k], h.Metrics[0].Max[k]; v == nil || *v != 1500 || m == nil || *m != 2600 {
		t.Errorf("the step with two slots: avg %v max %v, want 1500 and 2600", v, m)
	}
	filled := 0
	for _, v := range h.Metrics[0].Values {
		if v != nil {
			filled++
		}
	}
	if filled != 2 {
		t.Errorf("%d steps have a value, want 2 (an hour ago and two days back)", filled)
	}

	// The summary: each rig over the window, and the fleet.
	code, body, _ = get("admin", "/v1/on-air/summary?window=7d")
	var sum struct {
		Expected int64
		Legend   map[string]string
		From, To time.Time
		Rigs     []struct {
			ID          string
			Samples     int
			First, Last *time.Time
			Gaps        []onAirGap
			Metrics     []struct {
				Name                       string
				Mean, P95, Peak, Low, Last float64
				PeakAt                     time.Time `json:"peak_at"`
				Samples                    int
			}
		}
		Fleet []struct {
			Name    string
			Peak    float64
			PeakRig string `json:"peak_rig"`
			Mean    float64
			Rigs    int
		}
	}
	if err := json.Unmarshal([]byte(body), &sum); code != http.StatusOK || err != nil {
		t.Fatalf("summary: %d %v %s", code, err, body)
	}
	if sum.Expected != 7*288 || len(sum.Rigs) != 2 {
		t.Fatalf("summary shape: %s", body)
	}
	for _, rg := range sum.Rigs {
		if rg.ID != "rig_a" {
			continue
		}
		mem := rg.Metrics[0]
		if rg.Samples != 3 || mem.Name != "Memory" || mem.Peak != 2600 || mem.Low != 500 || mem.Last != 2000 || mem.Samples != 3 || mem.Mean != 1166.7 || mem.P95 != 2000 {
			t.Errorf("rig_a over 7 days: %+v", rg)
		}
		if mem.PeakAt.Unix() != base+300 {
			t.Errorf("the peak's slot: %v, want %v", mem.PeakAt.Unix(), base+300)
		}
		if rg.First == nil || rg.First.Unix() != slot-2*86400 || rg.Last == nil || rg.Last.Unix() != base+300 {
			t.Errorf("first and last: %v %v", rg.First, rg.Last)
		}
		// Off from two days back until an hour ago, and silent since.
		if len(rg.Gaps) != 2 || rg.Gaps[0].From.Unix() != slot-2*86400+300 || rg.Gaps[0].To.Unix() != base || rg.Gaps[1].From.Unix() != base+600 {
			t.Errorf("gaps: %+v", rg.Gaps)
		}
	}
	if sum.Legend["peak"] == "" || sum.To.Sub(sum.From) != 7*24*time.Hour {
		t.Errorf("legend %v, window %v to %v", sum.Legend, sum.From, sum.To)
	}
	if fl := sum.Fleet[0]; fl.Name != "Memory" || fl.Peak != 3100 || fl.PeakRig == "" || fl.Rigs != 2 {
		t.Errorf("fleet: %+v", sum.Fleet)
	}
	if code, body, _ := get("admin", "/v1/on-air/summary?window=24h&rig=rig_a"); code != http.StatusOK || strings.Contains(body, "rig_b") || !strings.Contains(body, `"samples":2`) {
		t.Errorf("one rig over a day: %d %s", code, body)
	}

	// The export, as CSV: every stored slot, and no formulas from a rig.
	code, body, hdr := get("admin", "/v1/on-air/samples?window=7d&rig=rig_a&format=csv")
	recs, err := csv.NewReader(strings.NewReader(body)).ReadAll()
	if code != http.StatusOK || err != nil || !strings.HasPrefix(hdr.Get("Content-Type"), "text/csv") {
		t.Fatalf("csv: %d %v %q", code, err, hdr.Get("Content-Type"))
	}
	if len(recs) != 5 || strings.Join(recs[0], ",") != "time,rig_id,rig,metric,unit,avg,max" {
		t.Fatalf("csv rows: %v", recs)
	}
	if r := recs[1]; r[1] != "rig_a" || r[3] != "Memory" || r[4] != "MB" || r[5] != "500" || r[6] != "600" {
		t.Errorf("oldest first: %v", r)
	}
	if !strings.Contains(body, "'=evil") {
		t.Errorf("a name starting with = went out as it was:\n%s", body)
	}
	if code, body, _ := get("admin", "/v1/on-air/samples?window=30d"); code != http.StatusOK || !strings.Contains(body, `"rig_b"`) || !strings.Contains(body, `"avg":3000`) {
		t.Errorf("json, every rig: %d %s", code, body)
	}

	// Refusals.
	for path, want := range map[string]int{
		"/v1/on-air/summary?window=1y":            http.StatusBadRequest,
		"/v1/on-air/samples?rig=rig_nope":         http.StatusNotFound,
		"/v1/on-air/samples?format=xml":           http.StatusBadRequest,
		"/v1/on-air/history?rig=rig_a&window=":    http.StatusOK,
		"/v1/on-air/history?rig=rig_a&window=90d": http.StatusOK,
		"/v1/on-air/summary?window=90d":           http.StatusOK,
	} {
		if code, _, _ := get("admin", path); code != want {
			t.Errorf("%s: %d, want %d", path, code, want)
		}
	}
	for _, path := range []string{"/v1/on-air/summary", "/v1/on-air/samples", "/v1/on-air/history?rig=rig_a&window=30d"} {
		if code, _, _ := get("drive", path); code != http.StatusForbidden {
			t.Errorf("a drive user got %d from %s", code, path)
		}
	}
}

func TestOnAirSummaryIsCachedUntilTheNextSlot(t *testing.T) {
	f := newFullStation(t)
	online := true
	f.s.onair.online = func(string) bool { return online }
	samples := func() (int, bool) {
		t.Helper()
		ck, _ := f.session(f.users["admin"].ID, stageSignedIn)
		r := httptest.NewRequest("GET", "/v1/on-air/summary?window=24h&rig=rig_a", nil)
		r.AddCookie(ck)
		w := httptest.NewRecorder()
		f.h.ServeHTTP(w, r)
		var v onAirSummaryView
		if err := json.Unmarshal(w.Body.Bytes(), &v); err != nil || len(v.Rigs) != 1 {
			t.Fatalf("summary: %v %s", err, w.Body)
		}
		if !strings.Contains(strings.ReplaceAll(w.Body.String(), " ", ""), `"unit":""`) {
			t.Errorf("a metric without a unit lost the field: %s", w.Body)
		}
		return v.Rigs[0].Samples, v.Rigs[0].Online
	}
	slot := onAirSlotOf(time.Now())
	f.db.PutSample(f.ctx, "rig_a", slot-600, []byte(`{"Memory":{"a":1,"m":1}}`))
	if n, on := samples(); n != 1 || !on {
		t.Fatalf("first: %d samples, online %v", n, on)
	}
	f.db.PutSample(f.ctx, "rig_a", slot-300, []byte(`{"Memory":{"a":2,"m":2}}`))
	online = false
	n, on := samples()
	if on {
		t.Error("online came from the cache")
	}
	// Unless the clock just crossed into the next slot, the numbers did.
	if onAirSlotOf(time.Now()) == slot && n != 1 {
		t.Errorf("within the slot: %d samples, want the cached 1", n)
	}
	f.s.onairSummaries.slot = 0 // as when the next slot starts
	if n, _ := samples(); n != 2 {
		t.Errorf("after the slot: %d samples, want 2", n)
	}
}

func TestOnAirPrune(t *testing.T) {
	f := newFullStation(t)
	now := time.Now()
	old, fresh := now.Add(-onAirMaxAgeDefault-time.Hour).Unix(), now.Add(-time.Hour).Unix()
	f.db.PutSample(f.ctx, "rig_a", old, []byte(`{}`))
	f.db.PutSample(f.ctx, "rig_a", fresh, []byte(`{}`))
	f.s.pruneOnAir(f.ctx, now) // --on-air-max-age 0: kept for ever
	if rows, _ := f.db.Samples(f.ctx, "rig_a", 0, now.Unix()); len(rows) != 2 {
		t.Fatalf("pruned with no limit set: %+v", rows)
	}
	f.s.onairMaxAge = onAirMaxAgeDefault
	f.s.pruneOnAir(f.ctx, now)
	rows, _ := f.db.Samples(f.ctx, "rig_a", 0, now.Unix())
	if len(rows) != 1 || rows[0].At != fresh {
		t.Errorf("after pruning: %+v", rows)
	}
	f.db.PutSample(f.ctx, "rig_a", old, []byte(`{}`))
	f.s.pruneOnAir(f.ctx, now.Add(time.Minute)) // not due again for an hour
	if rows, _ := f.db.Samples(f.ctx, "rig_a", 0, now.Unix()); len(rows) != 2 {
		t.Errorf("pruned again within the hour: %+v", rows)
	}
}

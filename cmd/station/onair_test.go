package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/VibiumDev/station"
)

func TestNaturalCompare(t *testing.T) {
	in := []string{"roadie-10", "roadie-2", "roadie-010", "roadie-02", "pi-a", "roadie-9"}
	want := []string{"pi-a", "roadie-2", "roadie-02", "roadie-9", "roadie-10", "roadie-010"}
	got := append([]string(nil), in...)
	for i := range got {
		for j := i + 1; j < len(got); j++ {
			if naturalCompare(got[j], got[i]) < 0 {
				got[i], got[j] = got[j], got[i]
			}
		}
	}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Errorf("sorted %v, want %v", got, want)
	}
}

func TestOnAirSnapshot(t *testing.T) {
	f := newFullStation(t)
	online := map[string]bool{"rig_a": true}
	f.s.onair.online = func(id string) bool { return online[id] }
	since := time.Now().Add(-time.Minute).Truncate(time.Second)
	f.s.onair.set("rig_a", station.RigStatus{Version: "v1", Host: station.HostStatus{TempC: 50},
		Devices: []station.DeviceStatus{{Name: "phone", State: station.DeviceDeadAir, Since: since, Note: "phone off USB",
			Checks: []station.StatusCheck{{Name: "USB", OK: false}}, Counts: []station.StatusCount{{Name: "USB resets", N: 3}}}}})
	// rig_b reported once, but it is offline now: off air, whatever it said.
	f.s.onair.set("rig_b", station.RigStatus{Devices: []station.DeviceStatus{{Name: "phone", State: station.DeviceOnAir}}})

	v, err := f.s.onAirSnapshot(f.ctx, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if len(v.Rigs) != 2 || v.Rigs[0].ID != "rig_b" || v.Rigs[1].ID != "rig_a" {
		t.Fatalf("rigs not worst first: %+v", v.Rigs)
	}
	if d := v.Rigs[0].Devices[0]; d.State != stateOffAir {
		t.Errorf("offline rig's device: %s", d.State)
	}
	d := v.Rigs[1].Devices[0]
	if d.State != station.DeviceDeadAir || d.Note != "phone off USB" || !d.Since.Equal(since) || len(d.Counts) != 1 {
		t.Errorf("reported device: %+v", d)
	}
	if v.Counts[stateOffAir] != 1 || v.Counts[station.DeviceDeadAir] != 1 {
		t.Errorf("counts: %v", v.Counts)
	}

	// A report older than onAirStale no longer counts.
	v, _ = f.s.onAirSnapshot(f.ctx, time.Now().Add(onAirStale+time.Second))
	for _, r := range v.Rigs {
		if r.ID == "rig_a" && r.Devices[0].State != stateNoReport {
			t.Errorf("stale report still used: %s", r.Devices[0].State)
		}
	}
}

func TestOnAirEvents(t *testing.T) {
	f := newFullStation(t)
	get := func(who string) (int, string) {
		ck, _ := f.session(f.users[who].ID, stageSignedIn)
		ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
		defer cancel()
		r := httptest.NewRequest("GET", "/v1/on-air/events", nil).WithContext(ctx)
		r.AddCookie(ck)
		w := httptest.NewRecorder()
		f.h.ServeHTTP(w, r)
		body, _ := io.ReadAll(w.Result().Body)
		return w.Code, string(body)
	}
	code, body := get("admin")
	if code != http.StatusOK || !strings.HasPrefix(body, "data: {") {
		t.Fatalf("admin: %d %q", code, body)
	}
	if n := strings.Count(body, "data: "); n != 1 {
		t.Errorf("%d frames in 1.5 s with nothing changing, want 1", n)
	}
	var v onAirView
	if err := json.Unmarshal([]byte(strings.TrimSpace(strings.TrimPrefix(body, "data: "))), &v); err != nil || len(v.Rigs) != 2 {
		t.Errorf("frame: %v %+v", err, v)
	}
	if code, _ := get("drive"); code != http.StatusForbidden {
		t.Errorf("a drive user got %d", code)
	}

	r := httptest.NewRequest("GET", "/onair", nil)
	w := httptest.NewRecorder()
	f.h.ServeHTTP(w, r)
	if w.Code != http.StatusMovedPermanently || w.Header().Get("Location") != "/on-air" {
		t.Errorf("/onair: %d %s", w.Code, w.Header().Get("Location"))
	}
}

func TestOnAirRing(t *testing.T) {
	r := newRing(5*time.Second, 4) // 20 s
	r.put(100, map[string]float64{"a": 1, "b": 2})
	r.put(105, map[string]float64{"a": 1.26})
	r.put(115, map[string]float64{"a": 3})
	start, vals := r.series("a", 117)
	if start != 100 || len(vals) != 4 || vals[0] != 1.0 || vals[1] != 1.3 || vals[2] != nil || vals[3] != 3.0 {
		t.Errorf("a from %d: %v", start, vals)
	}
	if _, b := r.series("b", 117); b[0] != 2.0 || b[1] != nil {
		t.Errorf("b: %v (a sample without b must not keep b's old value)", b)
	}
	r.put(120, map[string]float64{"a": 4}) // overwrites the slot of 100
	if start, vals := r.series("a", 122); start != 105 || vals[3] != 4.0 || vals[0] != 1.3 {
		t.Errorf("after wrapping, from %d: %v", start, vals)
	}
}

func TestOnAirWarning(t *testing.T) {
	now := time.Now()
	ok := onAirDevice{State: station.DeviceOnAir}
	if w := onAirWarning(now, ok, station.HostStatus{TempC: 60}, 10*time.Millisecond); w != "" {
		t.Errorf("a healthy device warned: %q", w)
	}
	recent := ok
	recent.Issue, recent.IssueAt = "dropped off USB", now.Add(-3*time.Minute)
	if w := onAirWarning(now, recent, station.HostStatus{}, 0); w != "dropped off USB" {
		t.Errorf("recent issue: %q", w)
	}
	recent.IssueAt = now.Add(-warnIssueWithin - time.Second)
	if w := onAirWarning(now, recent, station.HostStatus{}, 0); w != "" {
		t.Errorf("an old issue still warns: %q", w)
	}
	warned := ok
	warned.warn = "video dropped 7 times in the last hour"
	if w := onAirWarning(now, warned, station.HostStatus{}, 0); w != warned.warn {
		t.Errorf("the rig's warning: %q", w)
	}
	if w := onAirWarning(now, ok, station.HostStatus{Throttled: "under-voltage now"}, 0); w != "under-voltage now" {
		t.Errorf("throttling: %q", w)
	}
	if w := onAirWarning(now, ok, station.HostStatus{Throttled: "throttled since boot"}, 0); w != "" {
		t.Errorf("throttling in the past warns: %q", w)
	}
	if w := onAirWarning(now, ok, station.HostStatus{TempC: 81}, 0); w != "hot · 81 °C" {
		t.Errorf("hot: %q", w)
	}
	if w := onAirWarning(now, ok, station.HostStatus{}, 1500*time.Millisecond); w != "slow link · 1.5 s" {
		t.Errorf("slow: %q", w)
	}
}

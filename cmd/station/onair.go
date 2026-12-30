package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/VibiumDev/station"
)

// On air: one live page for admins with every rig and device at a glance.
// Rigs report on themselves over their tunnels (station.RigStatus); the
// station adds what it knows itself, whether the rig is online and who
// holds each device, and streams the whole picture to the page whenever it
// changes.

// onAirStale is how long a report counts as current. Rigs report every few
// seconds; an online rig silent for longer has stopped reporting.
const onAirStale = 30 * time.Second

// onAir keeps the last report of each rig. The zero value is ready.
type onAir struct {
	mu      sync.Mutex
	reports map[string]onAirReport
	online  func(rigID string) bool // tests only; nil asks the tunnel
}

type onAirReport struct {
	status station.RigStatus
	at     time.Time
}

// set is the tunnel's OnStatus.
func (o *onAir) set(rigID string, st station.RigStatus) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.reports == nil {
		o.reports = map[string]onAirReport{}
	}
	o.reports[rigID] = onAirReport{status: st, at: time.Now()}
}

func (o *onAir) get(rigID string) (onAirReport, bool) {
	o.mu.Lock()
	defer o.mu.Unlock()
	r, ok := o.reports[rigID]
	return r, ok
}

// Device states on the page, worst first. The rig reports on_air, asleep
// and dead_air; the station adds off_air (the rig is offline) and
// no_report (online, but its report is missing or old).
const (
	stateOffAir   = "off_air"
	stateNoReport = "no_report"
	// stateWarning is a device that works but needs watching: a recent
	// issue, the rig's own warning, a hot or throttling host, or a slow
	// link (onAirWarning).
	stateWarning = "warning"
)

// When a working device counts as a warning.
const (
	warnIssueWithin = 10 * time.Minute
	warnTempC       = 80
	warnRTT         = time.Second
)

func stateRank(s string) int {
	switch s {
	case stateOffAir:
		return 0
	case station.DeviceDeadAir:
		return 1
	case stateWarning:
		return 2
	case stateNoReport:
		return 3
	case station.DeviceAsleep:
		return 4
	}
	return 5
}

// onAirWarning says, in a few words, why a working device needs watching,
// or "" when it doesn't.
func onAirWarning(now time.Time, d onAirDevice, host station.HostStatus, rtt time.Duration) string {
	switch {
	case d.Issue != "" && now.Sub(d.IssueAt) < warnIssueWithin:
		return d.Issue
	case d.warn != "":
		return d.warn
	case strings.Contains(host.Throttled, "now"):
		return host.Throttled
	case host.TempC >= warnTempC:
		return fmt.Sprintf("hot · %.0f °C", host.TempC)
	case rtt >= warnRTT:
		return fmt.Sprintf("slow link · %.1f s", rtt.Seconds())
	}
	return ""
}

type onAirView struct {
	Rigs   []onAirRig     `json:"rigs"`
	Counts map[string]int `json:"counts"` // devices by state
}

type onAirRig struct {
	ID       string              `json:"id"`
	Name     string              `json:"name"`
	Online   bool                `json:"online"`
	Reported time.Time           `json:"reported,omitzero"` // the last report
	Version  string              `json:"version,omitempty"`
	Host     *station.HostStatus `json:"host,omitempty"`
	Devices  []onAirDevice       `json:"devices"`
	// At a glance, from the last report and the station's own measures.
	CPU    *float64 `json:"cpu,omitempty"`    // percent, when the rig reports it
	RTTms  *float64 `json:"rtt_ms,omitempty"` // the last ping's round trip
	Issues []int64  `json:"issues_24h"`       // unix seconds of the last day's issues
	worst  int
}

type onAirDevice struct {
	ID      string                `json:"id"`
	Name    string                `json:"name"`
	Title   string                `json:"title"`
	State   string                `json:"state"`
	Since   time.Time             `json:"since,omitzero"`
	Note    string                `json:"note,omitempty"`
	Checks  []station.StatusCheck `json:"checks,omitempty"`
	Counts  []station.StatusCount `json:"counts,omitempty"`
	Issue   string                `json:"last_issue,omitempty"`
	IssueAt time.Time             `json:"last_issue_at,omitzero"`
	Warning string                `json:"warning,omitempty"` // why it is a warning
	warn    string                // the rig's own reason to watch it
	Holder  string                `json:"holder,omitempty"`
	Held    time.Time             `json:"held,omitzero"`
}

// onAirSnapshot is the whole picture, worst rigs first. It holds no
// clock reading of its own, so it changes only when something does.
func (s *server) onAirSnapshot(ctx context.Context, now time.Time) (onAirView, error) {
	rigs, err := s.db.Rigs(ctx)
	if err != nil {
		return onAirView{}, err
	}
	isOnline := s.tunnel.IsOnline
	if s.onair.online != nil {
		isOnline = s.onair.online
	}
	v := onAirView{Counts: map[string]int{}}
	for _, rg := range rigs {
		r := onAirRig{ID: rg.ID, Name: rg.Name, Online: isOnline(rg.ID), worst: 5}
		rep, ok := s.onair.get(rg.ID)
		current := ok && r.Online && now.Sub(rep.at) < onAirStale
		if ok {
			r.Reported, r.Version = rep.at.Truncate(time.Second), rep.status.Version
			host := rep.status.Host
			r.Host = &host
			for _, m := range rep.status.Metrics {
				if m.Name == "CPU" && current {
					v := math.Round(m.Value)
					r.CPU = &v
				}
			}
		}
		if _, _, rtt, up := s.tunnel.Stats(rg.ID); up && rtt > 0 {
			v := math.Round(float64(rtt)/float64(time.Millisecond)*10) / 10
			r.RTTms = &v
		}
		r.Issues = s.onairHistory.issuesOf(rg.ID, now)
		reported := map[string]station.DeviceStatus{}
		if current {
			for _, d := range rep.status.Devices {
				reported[d.Name] = d
			}
		}
		for _, d := range rg.Devices {
			dv := onAirDevice{ID: d.ID, Name: d.Name(), Title: d.Title()}
			ds, have := reported[dv.Name]
			switch {
			case !r.Online:
				dv.State = stateOffAir
			case !have:
				dv.State = stateNoReport
			default:
				dv.State, dv.Since, dv.Note, dv.Checks, dv.Counts = ds.State, ds.Since, ds.Note, ds.Checks, ds.Counts
				dv.Issue, dv.IssueAt, dv.warn = ds.LastIssue, ds.LastIssueAt, ds.Warn
				if dv.State == station.DeviceOnAir {
					_, _, rtt, _ := s.tunnel.Stats(rg.ID)
					if w := onAirWarning(now, dv, rep.status.Host, rtt); w != "" {
						dv.State, dv.Warning = stateWarning, w
					}
				}
			}
			if l, err := s.db.Current(ctx, d.ID); err == nil {
				dv.Holder, dv.Held = l.Subject, l.CreatedAt
			}
			r.worst = min(r.worst, stateRank(dv.State))
			v.Counts[dv.State]++
			r.Devices = append(r.Devices, dv)
		}
		if len(rg.Devices) == 0 && !r.Online {
			r.worst = 0
		}
		v.Rigs = append(v.Rigs, r)
	}
	slices.SortStableFunc(v.Rigs, func(a, b onAirRig) int {
		if a.worst != b.worst {
			return a.worst - b.worst
		}
		return naturalCompare(a.Name, b.Name)
	})
	return v, nil
}

// naturalCompare orders names with numbers in them by value, so roadie-2
// comes before roadie-10 and roadie-02 before roadie-010.
func naturalCompare(a, b string) int {
	tie := 0 // equal numbers written differently: the shorter one first
	for a != "" && b != "" {
		da, db := unicode.IsDigit(rune(a[0])), unicode.IsDigit(rune(b[0]))
		if da && db {
			na, ra := leadingNumber(a)
			nb, rb := leadingNumber(b)
			if na != nb {
				if na < nb {
					return -1
				}
				return 1
			}
			if tie == 0 {
				tie = (len(a) - len(ra)) - (len(b) - len(rb))
			}
			a, b = ra, rb
			continue
		}
		if a[0] != b[0] {
			return strings.Compare(a[:1], b[:1])
		}
		a, b = a[1:], b[1:]
	}
	if len(a) != len(b) {
		return len(a) - len(b)
	}
	return tie
}

func leadingNumber(s string) (uint64, string) {
	i := 0
	for i < len(s) && unicode.IsDigit(rune(s[i])) {
		i++
	}
	n, _ := strconv.ParseUint(s[:i], 10, 64)
	return n, s[i:]
}

// onAirJSON answers GET /v1/on-air (also /on-air.json and /on-air?f=json)
// with the picture once, plus what an agent reading it needs: when it was
// taken, and one plain line per device, worst first.
func (s *server) onAirJSON(w http.ResponseWriter, r *http.Request, p station.Principal) {
	now := time.Now()
	v, err := s.onAirSnapshot(r.Context(), now)
	if err != nil {
		apiError(w, http.StatusInternalServerError, err.Error())
		return
	}
	apiJSON(w, struct {
		At      time.Time `json:"at"`
		Summary []string  `json:"summary"`
		onAirView
		Legend map[string]string `json:"legend"`
		More   map[string]string `json:"more"`
	}{now.Truncate(time.Second), onAirSummary(v, now), v, onAirLegend, onAirMore})
}

// onAirMore names the endpoints with numbers over time, for agents.
var onAirMore = map[string]string{
	"history": "/v1/on-air/history?rig=<id>&window=1h|24h|7d|30d|90d: one rig's charts; 7d and longer come from the database, with each step's peak in max",
	"summary": "/v1/on-air/summary?window=24h|7d|30d|90d[&rig=<id>]: each rig's mean, p95, peak, low and last value per metric over the window, its gaps, and the fleet's peaks; max_age_s says how far back the station keeps samples",
	"samples": "/v1/on-air/samples?window=24h|7d|30d|90d[&rig=<id>][&format=csv]: the stored 5-minute samples (avg and max per metric)",
}

// onAirLegend says what each state means, for whoever reads the JSON.
var onAirLegend = map[string]string{
	station.DeviceOnAir:   "working",
	stateWarning:          "working, but it had an issue in the last 10 minutes, or its host is hot (80 °C or more), throttling, or slow to reach (round trip over 1 s); see warning",
	station.DeviceDeadAir: "the host is up but the device isn't usable; see note and checks",
	station.DeviceAsleep:  "working, but the device is asleep",
	stateNoReport:         "the host is online but hasn't reported for 30 s",
	stateOffAir:           "the host's tunnel to the station is down",
}

// onAirSummary is one line per device, worst first, e.g.
// "pi-a phone: dead air, off USB (not attached) for 12s".
func onAirSummary(v onAirView, now time.Time) []string {
	out := []string{}
	for _, r := range v.Rigs {
		for _, d := range r.Devices {
			line := fmt.Sprintf("%s %s: %s", r.Name, d.Name, strings.ReplaceAll(d.State, "_", " "))
			switch {
			case d.Warning != "":
				line += ", " + d.Warning
			case d.State == station.DeviceDeadAir && d.Note != "":
				line += ", " + strings.TrimSuffix(d.Note, ".")
			}
			if !d.Since.IsZero() && d.State != station.DeviceOnAir {
				line += fmt.Sprintf(" (since %s)", d.Since.Format(time.RFC3339))
			}
			if d.Issue != "" {
				line += fmt.Sprintf("; last issue %s %s ago", d.Issue, now.Sub(d.IssueAt).Round(time.Second))
			}
			if n := len(r.Issues); n == 1 {
				line += "; 1 issue in 24 h"
			} else if n > 1 {
				line += fmt.Sprintf("; %d issues in 24 h", n)
			}
			if d.Holder != "" {
				line += "; in use by " + d.Holder
			}
			out = append(out, line)
		}
	}
	return out
}

// onAirEvents streams the picture to the page: once at the start, then
// each time it changes, checked every second, with a comment every 15 s to
// keep proxies from closing an idle stream.
func (s *server) onAirEvents(w http.ResponseWriter, r *http.Request, p station.Principal) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		apiError(w, http.StatusInternalServerError, "streaming is not supported here")
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	var last []byte
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	quiet := 0
	for {
		v, err := s.onAirSnapshot(r.Context(), time.Now())
		if err == nil {
			data, _ := json.Marshal(v)
			if !bytes.Equal(data, last) {
				fmt.Fprintf(w, "data: %s\n\n", data)
				flusher.Flush()
				last, quiet = data, 0
			}
		}
		if quiet++; quiet >= 15 {
			fmt.Fprint(w, ": keep\n\n")
			flusher.Flush()
			quiet = 0
		}
		select {
		case <-r.Context().Done():
			return
		case <-tick.C:
		}
	}
}

func (s *server) onAirPage(w http.ResponseWriter, r *http.Request, p station.Principal) {
	if r.URL.Query().Get("f") == "json" {
		s.onAirJSON(w, r, p)
		return
	}
	s.render(w, "on-air", map[string]any{"Page": "on-air", "Principal": p, "CSRF": s.auth.csrfToken(r), "JamsOn": s.jams.on()})
}

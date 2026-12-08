package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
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
)

func stateRank(s string) int {
	switch s {
	case stateOffAir:
		return 0
	case station.DeviceDeadAir:
		return 1
	case stateNoReport:
		return 2
	case station.DeviceAsleep:
		return 3
	}
	return 4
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
	worst    int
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
		}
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
				dv.Issue, dv.IssueAt = ds.LastIssue, ds.LastIssueAt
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

// onAirJSON answers GET /v1/on-air with the picture once.
func (s *server) onAirJSON(w http.ResponseWriter, r *http.Request, p station.Principal) {
	v, err := s.onAirSnapshot(r.Context(), time.Now())
	if err != nil {
		apiError(w, http.StatusInternalServerError, err.Error())
		return
	}
	apiJSON(w, v)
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
	s.render(w, "on-air", map[string]any{"Page": "on-air", "Principal": p, "CSRF": s.auth.csrfToken(r), "JamsOn": s.jams.on()})
}

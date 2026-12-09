package station

import "time"

// RigStatus is what a rig reports about itself and its devices over its
// tunnel, every few seconds and whenever something changes, for the
// station's On air page. It is the rig's own account, device-neutral: the
// rig decides what its checks and counts are called.
type RigStatus struct {
	Version string         `json:"version,omitempty"` // the rig software's version
	Host    HostStatus     `json:"host"`
	Devices []DeviceStatus `json:"devices"`
	// Metrics are numbers the rig wants charted over time on On air, such
	// as its CPU load or frame rate, in display order.
	Metrics []StatusMetric `json:"metrics,omitempty"`
}

// StatusMetric is one number at the time of the report.
type StatusMetric struct {
	Name  string  `json:"name"`
	Value float64 `json:"value"`
	Unit  string  `json:"unit,omitempty"`
}

// HostStatus is the machine the rig runs on.
type HostStatus struct {
	UptimeS   int64   `json:"uptime_s,omitempty"`
	TempC     float64 `json:"temp_c,omitempty"`
	Throttled string  `json:"throttled,omitempty"` // empty when not; else why, briefly
	OS        string  `json:"os,omitempty"`        // kernel or OS version
}

// Device states, worst last. A device whose rig is offline is off air; the
// station knows that without a report.
const (
	DeviceOnAir   = "on_air"   // working
	DeviceAsleep  = "asleep"   // working, but the device is asleep
	DeviceDeadAir = "dead_air" // attached to the rig but not usable
)

// DeviceStatus is one device as its rig sees it.
type DeviceStatus struct {
	Name   string        `json:"name"`             // the device's name on the rig, as in its id
	State  string        `json:"state"`            // DeviceOnAir, DeviceAsleep or DeviceDeadAir
	Since  time.Time     `json:"since,omitzero"`   // when it entered that state
	Note   string        `json:"note,omitempty"`   // one line for people, e.g. why it is dead air
	Checks []StatusCheck `json:"checks,omitempty"` // in display order
	Counts []StatusCount `json:"counts,omitempty"` // events today, in display order
	// LastIssue is the rig's most recent problem with the device, in a few
	// words, and when; empty when it has none on record.
	LastIssue   string    `json:"last_issue,omitempty"`
	LastIssueAt time.Time `json:"last_issue_at,omitzero"`
	// Warn is why a working device needs watching, in a few words, as the
	// rig judges it (say, its video keeps dropping); empty when it doesn't.
	Warn string `json:"warn,omitempty"`
}

// StatusCheck is one part of a device that works or doesn't.
type StatusCheck struct {
	Name   string `json:"name"`
	OK     bool   `json:"ok"`
	Detail string `json:"detail,omitempty"`
}

// StatusCount is how many times something happened today, rig local time.
type StatusCount struct {
	Name string `json:"name"`
	N    int    `json:"n"`
}

// Limits a station applies to a report, so a rig cannot fill its memory or
// its pages.
const (
	maxStatusDevices = 32
	maxStatusItems   = 16
	maxStatusText    = 200
)

// Clean trims a report to the station's limits and drops devices with an
// unknown state.
func (s RigStatus) Clean() RigStatus {
	s.Version = clip(s.Version)
	s.Host.Throttled, s.Host.OS = clip(s.Host.Throttled), clip(s.Host.OS)
	var devs []DeviceStatus
	for _, d := range s.Devices {
		if len(devs) == maxStatusDevices {
			break
		}
		switch d.State {
		case DeviceOnAir, DeviceAsleep, DeviceDeadAir:
		default:
			continue
		}
		d.Name, d.Note, d.LastIssue, d.Warn = clip(d.Name), clip(d.Note), clip(d.LastIssue), clip(d.Warn)
		if len(d.Checks) > maxStatusItems {
			d.Checks = d.Checks[:maxStatusItems]
		}
		for i := range d.Checks {
			d.Checks[i].Name, d.Checks[i].Detail = clip(d.Checks[i].Name), clip(d.Checks[i].Detail)
		}
		if len(d.Counts) > maxStatusItems {
			d.Counts = d.Counts[:maxStatusItems]
		}
		for i := range d.Counts {
			d.Counts[i].Name = clip(d.Counts[i].Name)
		}
		devs = append(devs, d)
	}
	s.Devices = devs
	if len(s.Metrics) > maxStatusItems {
		s.Metrics = s.Metrics[:maxStatusItems]
	}
	for i := range s.Metrics {
		s.Metrics[i].Name, s.Metrics[i].Unit = clip(s.Metrics[i].Name), clip(s.Metrics[i].Unit)
	}
	return s
}

func clip(s string) string {
	if len(s) > maxStatusText {
		return s[:maxStatusText]
	}
	return s
}

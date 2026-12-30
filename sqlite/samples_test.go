package sqlite

import (
	"context"
	"testing"

	"fiatjaf.com/nostr"

	"github.com/VibiumDev/station"
)

func TestSamples(t *testing.T) {
	d := open(t)
	ctx := context.Background()
	for _, id := range []string{"rig_a", "rig_b"} {
		if err := d.PutRig(ctx, station.Rig{ID: id, Name: id, PubKey: nostr.Generate().Public()}); err != nil {
			t.Fatal(err)
		}
	}
	put := func(rig string, at int64, data string) {
		t.Helper()
		if err := d.PutSample(ctx, rig, at, []byte(data)); err != nil {
			t.Fatal(err)
		}
	}
	put("rig_a", 300, `{"a":1}`)
	put("rig_a", 600, `{"a":2}`)
	put("rig_a", 900, `{"a":3}`)
	put("rig_a", 600, `{"a":20}`) // the same slot again replaces it
	put("rig_b", 600, `{"b":1}`)

	got, err := d.Samples(ctx, "rig_a", 600, 900)
	if err != nil || len(got) != 1 || got[0].At != 600 || string(got[0].Data) != `{"a":20}` {
		t.Fatalf("from 600 up to 900: %+v %v", got, err)
	}
	if got, _ := d.Samples(ctx, "rig_a", 0, 1000); len(got) != 3 || got[0].At != 300 || got[2].At != 900 {
		t.Errorf("all of rig_a, oldest first: %+v", got)
	}

	if n, err := d.PruneSamples(ctx, 600); err != nil || n != 1 {
		t.Errorf("pruned %d %v, want the one sample before 600", n, err)
	}
	if got, _ := d.Samples(ctx, "rig_a", 0, 1000); len(got) != 2 {
		t.Errorf("after pruning: %+v", got)
	}

	// A removed rig takes its samples with it; an unknown rig is refused.
	if err := d.RemoveRig(ctx, "rig_a"); err != nil {
		t.Fatal(err)
	}
	if got, _ := d.Samples(ctx, "rig_a", 0, 1000); len(got) != 0 {
		t.Errorf("samples of a removed rig: %+v", got)
	}
	if got, _ := d.Samples(ctx, "rig_b", 0, 1000); len(got) != 1 {
		t.Errorf("another rig's samples: %+v", got)
	}
	if err := d.PutSample(ctx, "rig_gone", 600, []byte(`{}`)); err == nil {
		t.Error("kept a sample for a rig that isn't enrolled")
	}
}

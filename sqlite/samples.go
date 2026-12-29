package sqlite

import "context"

// A Sample is one rig's numbers over one slot, as the caller encoded them.
type Sample struct {
	At   int64 // the slot's start, unix seconds
	Data []byte
}

// PutSample keeps a rig's numbers for the slot starting at at.
func (d *DB) PutSample(ctx context.Context, rigID string, at int64, data []byte) error {
	_, err := d.db.ExecContext(ctx, `INSERT INTO rig_samples (rig_id, at, data) VALUES (?, ?, ?)
		ON CONFLICT (rig_id, at) DO UPDATE SET data = excluded.data`, rigID, at, string(data))
	return err
}

// Samples is a rig's samples with from <= at < to, oldest first.
func (d *DB) Samples(ctx context.Context, rigID string, from, to int64) ([]Sample, error) {
	rows, err := d.db.QueryContext(ctx, `SELECT at, data FROM rig_samples WHERE rig_id = ? AND at >= ? AND at < ? ORDER BY at`, rigID, from, to)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Sample
	for rows.Next() {
		var s Sample
		var data string
		if err := rows.Scan(&s.At, &data); err != nil {
			return nil, err
		}
		s.Data = []byte(data)
		out = append(out, s)
	}
	return out, rows.Err()
}

// PruneSamples drops samples older than before and says how many went.
func (d *DB) PruneSamples(ctx context.Context, before int64) (int64, error) {
	res, err := d.db.ExecContext(ctx, `DELETE FROM rig_samples WHERE at < ?`, before)
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

package main

import (
	"context"

	"github.com/jackc/pgx/v5/pgxpool"
)

// insertDelivery stores a verified delivery once. A delivery id already in
// the inbox for this provider is a retry or a replay: nothing is written and
// inserted is false, and the caller still acknowledges it.
func insertDelivery(ctx context.Context, db *pgxpool.Pool, provider string, d *delivery) (inserted bool, err error) {
	headers := map[string]string{"event": d.Event, "delivery": d.ID}
	if d.HookID != "" {
		headers["hook_id"] = d.HookID
	}
	tag, err := db.Exec(ctx,
		`INSERT INTO inbox (provider, delivery_id, headers, body)
		 VALUES ($1, $2, $3, $4)
		 ON CONFLICT (provider, delivery_id) DO NOTHING`,
		provider, d.ID, headers, d.Body)
	if err != nil {
		return false, err
	}
	return tag.RowsAffected() == 1, nil
}

CREATE INDEX outbox_events_unpublished_order
    ON subscriptions.outbox_events (created_at, id)
    WHERE published_at IS NULL;

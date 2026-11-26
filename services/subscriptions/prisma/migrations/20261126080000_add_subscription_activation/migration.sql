BEGIN;

CREATE TABLE subscriptions.students (
    id uuid PRIMARY KEY,
    display_name text NOT NULL,
    parent_name text,
    parent_email text,
    parent_phone text,
    created_at timestamptz(6) NOT NULL
);

CREATE TABLE subscriptions.tariffs (
    id uuid PRIMARY KEY,
    name text NOT NULL,
    lesson_count integer NOT NULL CHECK (lesson_count >= 1),
    validity_days integer NOT NULL CHECK (validity_days >= 1),
    transfer_limit integer NOT NULL CHECK (transfer_limit >= 0),
    notice_period_hours integer NOT NULL CHECK (notice_period_hours >= 0),
    created_at timestamptz(6) NOT NULL
);

CREATE TABLE subscriptions.subscriptions (
    id uuid PRIMARY KEY,
    student_id uuid NOT NULL REFERENCES subscriptions.students (id),
    tariff_id uuid NOT NULL REFERENCES subscriptions.tariffs (id),
    status text NOT NULL CHECK (status IN ('active', 'expired')),
    activated_at timestamptz(6) NOT NULL,
    expires_at timestamptz(6) NOT NULL,
    CHECK (expires_at > activated_at),
    UNIQUE (id, student_id)
);

CREATE TABLE subscriptions.lesson_rights (
    id uuid PRIMARY KEY,
    subscription_id uuid NOT NULL,
    student_id uuid NOT NULL,
    status text NOT NULL CHECK (status IN ('available', 'reserved', 'bound', 'consumed')),
    booking_id uuid,
    transfer_id uuid,
    created_at timestamptz(6) NOT NULL,
    FOREIGN KEY (subscription_id, student_id)
        REFERENCES subscriptions.subscriptions (id, student_id),
    CHECK (
        (status = 'available' AND booking_id IS NULL AND transfer_id IS NULL)
        OR (status = 'reserved' AND booking_id IS NULL AND transfer_id IS NOT NULL)
        OR (status = 'bound' AND booking_id IS NOT NULL AND transfer_id IS NULL)
        OR (status = 'consumed' AND booking_id IS NULL AND transfer_id IS NULL)
    )
);

CREATE TABLE subscriptions.right_operations (
    id uuid PRIMARY KEY,
    right_id uuid NOT NULL REFERENCES subscriptions.lesson_rights (id),
    kind text NOT NULL,
    from_status text,
    to_status text NOT NULL,
    event_id uuid,
    occurred_at timestamptz(6) NOT NULL,
    CHECK (
        kind <> 'created' OR (
            from_status IS NULL AND to_status = 'available' AND event_id IS NOT NULL
        )
    )
);

CREATE UNIQUE INDEX right_operations_create_once
    ON subscriptions.right_operations (right_id)
    WHERE kind = 'created';

CREATE TABLE subscriptions.http_idempotency_keys (
    id uuid PRIMARY KEY,
    actor_kind text NOT NULL,
    actor_id text NOT NULL,
    method text NOT NULL,
    path_template text NOT NULL,
    idempotency_key text NOT NULL,
    fingerprint text NOT NULL,
    status_code integer NOT NULL,
    response_body jsonb NOT NULL,
    created_at timestamptz(6) NOT NULL,
    CONSTRAINT http_idempotency_keys_scope_key
        UNIQUE (actor_kind, actor_id, method, path_template, idempotency_key)
);

COMMIT;

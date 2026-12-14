-- Schema from docs/spec.md, "Data model" and "Indexes".

CREATE TABLE events (
  event_id          text PRIMARY KEY,          -- dedup point (I2)
  recipient_user_id text NOT NULL,
  title text, body text,
  priority          smallint NOT NULL,         -- 1 = high, 0 = normal
  occurred_at timestamptz, received_at timestamptz NOT NULL DEFAULT now(),
  payload_hash      text NOT NULL
);

CREATE TABLE devices (
  token          text PRIMARY KEY,
  user_id        text NOT NULL,
  platform       text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  registered_at  timestamptz NOT NULL DEFAULT now(), -- bumped by every POST /devices
  invalidated_at timestamptz                   -- soft delete: 410 or DELETE
);

CREATE TABLE user_lanes (
  user_id  text PRIMARY KEY,
  next_seq bigint NOT NULL                     -- arrival order per user (I4)
);

CREATE TABLE deliveries (
  id              bigserial PRIMARY KEY,
  event_id        text NOT NULL REFERENCES events,
  user_id         text NOT NULL,
  device_token    text NOT NULL,
  seq             bigint NOT NULL,
  priority        smallint NOT NULL,         -- the event's own priority
  ready           boolean NOT NULL DEFAULT false, -- true only for its lane's head (I6)
  status          text NOT NULL,
  attempts        int NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  lease_until     timestamptz,
  last_error      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz, confirmed_at timestamptz,
  UNIQUE (event_id, device_token)            -- I3; also the callback lookup index
);

CREATE TABLE event_log (                     -- append-only timeline (I16)
  id bigserial PRIMARY KEY, event_id text NOT NULL, delivery_id bigint,
  at timestamptz NOT NULL DEFAULT now(), kind text NOT NULL, detail jsonb
);

-- Claim: only lane heads that are waiting to be sent, high priority first.
CREATE INDEX deliveries_claim_idx
  ON deliveries (priority DESC, next_attempt_at)
  WHERE ready AND status IN ('queued', 'retry_wait');

-- Next in lane, for promotion.
CREATE INDEX deliveries_lane_idx
  ON deliveries (user_id, priority, seq)
  WHERE status IN ('queued', 'retry_wait', 'in_flight');

-- Sweeper: expired leases.
CREATE INDEX deliveries_lease_idx
  ON deliveries (lease_until)
  WHERE status = 'in_flight';

-- Callback lookup uses the UNIQUE (event_id, device_token) constraint above.

-- Timeline.
CREATE INDEX event_log_event_idx
  ON event_log (event_id, at);

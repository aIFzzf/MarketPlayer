-- Reauthentication changes this identifier. OAuth token rotation does not.
ALTER TABLE broker_accounts ADD COLUMN IF NOT EXISTS binding_id UUID NOT NULL DEFAULT gen_random_uuid();

-- New and legacy records are distinguished by send_state. Never infer that an
-- old, interrupted submission is safe to send again.
ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS intent_id UUID,
  ADD COLUMN IF NOT EXISTS protection_id UUID REFERENCES position_protections(id),
  ADD COLUMN IF NOT EXISTS send_state TEXT CHECK (send_state IN ('prepared','sending','settled','unknown')),
  ADD COLUMN IF NOT EXISTS execution_mode CHAR(1) CHECK (execution_mode IN ('A','B','C')),
  ADD COLUMN IF NOT EXISTS local_reference TEXT,
  ADD COLUMN IF NOT EXISTS account_binding TEXT,
  ADD COLUMN IF NOT EXISTS review_required BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS notification_channels JSONB,
  ADD COLUMN IF NOT EXISTS notification_state TEXT CHECK (notification_state IN ('pending','sent','failed','unknown')),
  ADD COLUMN IF NOT EXISTS last_polled_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS next_poll_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS poll_lease_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS poll_lease_token UUID,
  ADD COLUMN IF NOT EXISTS poll_failures INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS poll_error TEXT;

CREATE TABLE IF NOT EXISTS order_review_issues (
  order_id UUID NOT NULL REFERENCES orders(id),
  reason TEXT NOT NULL,
  previous_status TEXT NOT NULL,
  previous_reference TEXT,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ,
  PRIMARY KEY (order_id, reason)
);

-- These are the exact formats emitted by the old local adapters. Do not guess
-- from an arbitrary string or mark a historical notification as delivered.
UPDATE orders SET execution_mode = CASE WHEN deep_link IS NULL THEN 'C' ELSE 'B' END,
  status = CASE WHEN deep_link IS NULL THEN 'notify_only' ELSE 'handoff' END,
  send_state = 'settled', local_reference = broker_order_id, broker_order_id = NULL,
  notification_state = CASE WHEN deep_link IS NULL THEN 'unknown' ELSE NULL END
WHERE send_state IS NULL AND status = 'submitted' AND order_role = 'entry'
  AND filled_quantity = 0 AND (
    (broker = 'longbridge' AND ((broker_order_id ~ '^LB-DEEPLINK-[0-9]+$' AND deep_link LIKE 'longbridge://%')
      OR (broker_order_id ~ '^LB-MANUAL-[0-9]+$' AND deep_link IS NULL)))
    OR (broker = 'futu' AND ((broker_order_id ~ '^DEEPLINK-[0-9]+$' AND deep_link LIKE 'futunn://%')
      OR (broker_order_id ~ '^MANUAL-[0-9]+$' AND deep_link IS NULL)))
  );

INSERT INTO order_review_issues (order_id, reason, previous_status, previous_reference)
SELECT id, 'duplicate_entry', status, COALESCE(broker_order_id, local_reference)
FROM orders WHERE intent_id IS NULL AND order_role = 'entry' AND delivery_id IN (
  SELECT delivery_id FROM orders WHERE order_role = 'entry' GROUP BY delivery_id HAVING COUNT(*) > 1
) ON CONFLICT DO NOTHING;

INSERT INTO order_review_issues (order_id, reason, previous_status, previous_reference)
SELECT o.id, 'unlinked_exit', o.status, o.broker_order_id FROM orders o
 WHERE o.send_state IS NULL AND o.order_role = 'exit'
 AND NOT EXISTS (SELECT 1 FROM position_protections p WHERE p.take_profit_order_id = o.id
   AND p.entry_order_id = o.parent_order_id AND p.user_id = o.user_id)
ON CONFLICT DO NOTHING;

INSERT INTO order_review_issues (order_id, reason, previous_status, previous_reference)
SELECT id, 'unverified_reference', status, broker_order_id FROM orders
WHERE send_state IS NULL AND (broker NOT IN ('longbridge','futu','binance')
  OR btrim(broker_order_id) ~* '^(LB-)?(DEEPLINK|MANUAL)-' OR deep_link IS NOT NULL
  OR (status IN ('submitted','partial_filled') AND NULLIF(btrim(broker_order_id),'') IS NULL))
ON CONFLICT DO NOTHING;

UPDATE orders o SET protection_id = p.id FROM position_protections p
WHERE o.send_state IS NULL AND o.order_role = 'exit' AND o.id = p.take_profit_order_id
  AND o.parent_order_id = p.entry_order_id AND o.user_id = p.user_id;

UPDATE orders o SET status = CASE WHEN status IN ('filled','cancelled','failed') THEN status ELSE 'reconciliation' END,
  review_required = TRUE, send_state = 'unknown', failure_message = 'Legacy order needs review'
WHERE o.intent_id IS NULL AND (o.send_state IS NULL OR o.status IN ('handoff','notify_only'))
  AND EXISTS (SELECT 1 FROM order_review_issues i WHERE i.order_id = o.id AND i.resolved_at IS NULL);

UPDATE orders SET execution_mode = CASE WHEN broker_order_id IS NOT NULL THEN 'A' END,
  send_state = CASE WHEN status IN ('pending','reconciliation') THEN 'unknown' ELSE 'settled' END,
  status = CASE WHEN status = 'pending' THEN 'reconciliation' ELSE status END
WHERE send_state IS NULL;

UPDATE signal_deliveries d SET status = o.status
FROM orders o WHERE o.order_role = 'entry' AND o.delivery_id = d.id AND o.intent_id IS NULL
  AND o.status IN ('handoff','notify_only','reconciliation') AND d.status IN ('confirmed','order_placed','order_failed')
  AND d.status IS DISTINCT FROM o.status;

CREATE UNIQUE INDEX IF NOT EXISTS orders_intent_once ON orders(intent_id) WHERE intent_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS orders_single_entry ON orders(delivery_id)
  WHERE order_role = 'entry' AND intent_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS orders_active_exit ON orders(protection_id)
  WHERE order_role = 'exit' AND status IN ('pending','submitted','partial_filled','reconciliation');
CREATE INDEX IF NOT EXISTS orders_protection_history ON orders(protection_id) WHERE protection_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS orders_broker_reference ON orders(broker,broker_order_id) WHERE broker_order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS orders_next_poll ON orders(next_poll_at, id)
  WHERE execution_mode = 'A' AND status IN ('submitted','partial_filled','reconciliation');

CREATE TABLE IF NOT EXISTS order_reservations (
  intent_id UUID PRIMARY KEY,
  delivery_id UUID NOT NULL REFERENCES signal_deliveries(id),
  user_id UUID NOT NULL REFERENCES users(id),
  broker VARCHAR(20) NOT NULL,
  currency VARCHAR(16) NOT NULL,
  market VARCHAR(10) NOT NULL,
  symbol VARCHAR(40) NOT NULL,
  direction VARCHAR(10) NOT NULL,
  reserved_cash NUMERIC NOT NULL CHECK (reserved_cash >= 0),
  reserved_units NUMERIC NOT NULL CHECK (reserved_units >= 0),
  initial_cash NUMERIC CHECK (initial_cash >= 0),
  initial_units NUMERIC CHECK (initial_units >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  released_at TIMESTAMPTZ,
  release_reason TEXT
);
CREATE INDEX IF NOT EXISTS reservations_open ON order_reservations(user_id,broker) WHERE released_at IS NULL;

CREATE TABLE IF NOT EXISTS order_reconciliation_log (
  order_id UUID NOT NULL REFERENCES orders(id),
  version INTEGER NOT NULL,
  actor_id UUID NOT NULL REFERENCES users(id),
  evidence_ref TEXT NOT NULL CHECK (length(btrim(evidence_ref)) BETWEEN 1 AND 256),
  resolution TEXT NOT NULL CHECK (resolution IN ('filled','cancelled')),
  filled_quantity NUMERIC NOT NULL CHECK (filled_quantity >= 0),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (order_id, version)
);

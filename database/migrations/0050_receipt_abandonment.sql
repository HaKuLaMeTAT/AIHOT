-- Operator closure is independent of whether the provider billed the request.
ALTER TABLE receipts ADD COLUMN abandoned_at timestamptz;

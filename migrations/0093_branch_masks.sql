-- 0093: branch data masking (M6.7). Additive: a new table and a new nullable column.

-- Columns whose values are replaced in every branch made with data, right after the copy and before
-- the branch can be used. Kept on main; a branch never sees the original values of these columns.
CREATE TABLE IF NOT EXISTS bauta.branch_masks (
  schema_name text NOT NULL,
  table_name  text NOT NULL,
  column_name text NOT NULL,
  strategy    text NOT NULL CHECK (strategy IN ('null', 'redact', 'email', 'phone', 'hash', 'zero')),
  created_by  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (schema_name, table_name, column_name)
);

-- What was masked in this branch's copy: [{table, columns, rows}].
ALTER TABLE bauta.branches ADD COLUMN IF NOT EXISTS masked jsonb;

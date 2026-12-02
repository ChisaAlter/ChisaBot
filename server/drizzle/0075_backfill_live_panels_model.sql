-- CB-088：幂等回填存量寄生在 live_panels.source_state['__meta_model'].value 的面板独立模型至正式列 live_panels.model，并剥离寄生键。
UPDATE "live_panels"
SET
  "model" = CASE
    WHEN "model" IS NULL
      AND jsonb_typeof("source_state" -> '__meta_model' -> 'value') = 'string'
      AND length(btrim("source_state" -> '__meta_model' ->> 'value')) > 0
    THEN left(btrim("source_state" -> '__meta_model' ->> 'value'), 200)
    ELSE "model"
  END,
  "source_state" = "source_state" - '__meta_model'
WHERE jsonb_typeof("source_state") = 'object'
  AND "source_state" ? '__meta_model';

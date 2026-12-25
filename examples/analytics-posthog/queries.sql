-- Marque reader delivery: standalone HogQL queries
-- Site: site.example   Environment: production   Range: last 14 days
-- Generated from marque.posthog_dashboard.v1 by examples/analytics-posthog/provision-dashboard.mjs. Do not edit.
-- Run one statement at a time, with `hog query check` or `hog query run`.

-- reader_requests_over_time
-- Requests by assistant · site.example (production)
SELECT
  toStartOfDay(timestamp) AS day,
  countIf(properties.marque_reader = 'ChatGPT-User') AS chatgpt_user,
  countIf(properties.marque_reader = 'Claude-User') AS claude_user,
  countIf(properties.marque_reader = 'Perplexity-User') AS perplexity_user,
  count() AS total_requests
FROM events
WHERE event = 'marque_reader_response'
  AND properties.marque_site = 'site.example'
  AND properties.marque_environment = 'production'
  AND timestamp >= now() - INTERVAL 14 DAY
GROUP BY day
ORDER BY day ASC
LIMIT 1000;

-- top_pages
-- Top pages · site.example (production)
SELECT
  properties.marque_page AS page,
  count() AS requests,
  countIf(properties.marque_result IN ('compact', 'original')) AS delivered,
  countIf(properties.marque_result = 'compact') AS compact,
  countIf(properties.marque_result = 'original') AS original,
  countIf(properties.marque_result = 'error') AS errors,
  round(100.0 * countIf(properties.marque_result = 'compact') / nullIf(countIf(properties.marque_result IN ('compact', 'original')), 0), 1) AS compact_rate_pct,
  sumIf(toInt64OrZero(toString(properties.marque_html_bytes_saved)), coalesce(toString(properties.marque_bytes_measured), 'false') = 'true') AS bytes_saved,
  countIf(properties.marque_result = 'compact' AND properties.marque_format = 'html') AS compact_html,
  countIf(properties.marque_result = 'compact' AND properties.marque_format = 'markdown') AS compact_markdown,
  countIf(coalesce(toString(properties.marque_processing_measured), 'false') = 'true' AND toInt64OrNull(toString(properties.marque_processing_us)) IS NOT NULL AND toInt64OrNull(toString(properties.marque_processing_us)) >= 0) AS latency_measured,
  count() - countIf(coalesce(toString(properties.marque_processing_measured), 'false') = 'true' AND toInt64OrNull(toString(properties.marque_processing_us)) IS NOT NULL AND toInt64OrNull(toString(properties.marque_processing_us)) >= 0) AS latency_unmeasured
FROM events
WHERE event = 'marque_reader_response'
  AND properties.marque_site = 'site.example'
  AND properties.marque_environment = 'production'
  AND timestamp >= now() - INTERVAL 14 DAY
GROUP BY page
ORDER BY requests DESC, page ASC
LIMIT 50;

-- compact_rate_over_time
-- Compact responses · site.example (production)
SELECT
  toStartOfDay(timestamp) AS day,
  round(100.0 * countIf(properties.marque_result = 'compact') / nullIf(countIf(properties.marque_result IN ('compact', 'original')), 0), 1) AS compact_rate_pct,
  countIf(properties.marque_result = 'compact') AS compact,
  countIf(properties.marque_result = 'original') AS original,
  countIf(properties.marque_result IN ('compact', 'original')) AS delivered
FROM events
WHERE event = 'marque_reader_response'
  AND properties.marque_site = 'site.example'
  AND properties.marque_environment = 'production'
  AND timestamp >= now() - INTERVAL 14 DAY
GROUP BY day
ORDER BY day ASC
LIMIT 1000;

-- original_reasons
-- Why readers got the original · site.example (production)
SELECT
  properties.marque_reason AS reason,
  count() AS requests,
  uniqExact(properties.marque_page) AS pages_affected,
  uniqExact(properties.marque_reader) AS readers_affected,
  max(timestamp) AS last_seen
FROM events
WHERE event = 'marque_reader_response'
  AND properties.marque_site = 'site.example'
  AND properties.marque_environment = 'production'
  AND properties.marque_result = 'original'
  AND timestamp >= now() - INTERVAL 14 DAY
GROUP BY reason
ORDER BY requests DESC, reason ASC
LIMIT 50;

-- bytes_saved
-- Decoded bytes saved · site.example (production)
SELECT
  toStartOfDay(timestamp) AS day,
  sumIf(toInt64OrZero(toString(properties.marque_html_bytes_saved)), coalesce(toString(properties.marque_bytes_measured), 'false') = 'true') AS bytes_saved,
  sumIf(toInt64OrZero(toString(properties.marque_html_bytes_before)), coalesce(toString(properties.marque_bytes_measured), 'false') = 'true') AS bytes_before,
  sumIf(toInt64OrZero(toString(properties.marque_html_bytes_after)), coalesce(toString(properties.marque_bytes_measured), 'false') = 'true') AS bytes_after,
  round(100.0 * sumIf(toInt64OrZero(toString(properties.marque_html_bytes_saved)), coalesce(toString(properties.marque_bytes_measured), 'false') = 'true') / nullIf(sumIf(toInt64OrZero(toString(properties.marque_html_bytes_before)), coalesce(toString(properties.marque_bytes_measured), 'false') = 'true'), 0), 1) AS percent_saved,
  countIf(coalesce(toString(properties.marque_bytes_measured), 'false') = 'true') AS measured_responses,
  countIf(properties.marque_result IN ('compact', 'original') AND coalesce(toString(properties.marque_bytes_measured), 'false') != 'true') AS unmeasured_delivered
FROM events
WHERE event = 'marque_reader_response'
  AND properties.marque_site = 'site.example'
  AND properties.marque_environment = 'production'
  AND timestamp >= now() - INTERVAL 14 DAY
GROUP BY day
ORDER BY day ASC
LIMIT 1000;

-- serving_errors
-- Serving errors · site.example (production)
SELECT
  properties.marque_reason AS reason,
  properties.marque_page AS page,
  properties.marque_adapter AS adapter,
  count() AS errors,
  max(timestamp) AS last_seen
FROM events
WHERE event = 'marque_reader_response'
  AND properties.marque_site = 'site.example'
  AND properties.marque_environment = 'production'
  AND properties.marque_result = 'error'
  AND timestamp >= now() - INTERVAL 14 DAY
GROUP BY reason, page, adapter
ORDER BY errors DESC, reason ASC, page ASC
LIMIT 50;

-- delivery_health
-- Queue health · site.example (production)
SELECT
  properties.marque_worker_id AS worker_id,
  max(timestamp) AS last_heartbeat,
  dateDiff('minute', max(timestamp), now()) AS minutes_since_heartbeat,
  argMax(properties.marque_worker_status, timestamp) AS latest_status,
  argMax(tuple(toInt64OrNull(toString(properties.marque_outbox_pending))), timestamp).1 AS latest_outbox_pending,
  argMax(tuple(toInt64OrNull(toString(properties.marque_outbox_dead_letter))), timestamp).1 AS latest_dead_letters,
  argMax(tuple(toInt64OrNull(toString(properties.marque_outbox_oldest_age_seconds))), timestamp).1 AS latest_oldest_age_sec,
  max(toInt64OrNull(toString(properties.marque_outbox_oldest_age_seconds))) AS max_oldest_age_sec,
  sum(toInt64OrZero(toString(properties.marque_batch_delivered))) AS total_delivered,
  sum(toInt64OrZero(toString(properties.marque_batch_retried))) AS total_retried,
  sum(toInt64OrZero(toString(properties.marque_batch_deferred))) AS total_deferred,
  sum(toInt64OrZero(toString(properties.marque_batch_dead_lettered))) AS total_dead_lettered,
  argMaxIf(properties.marque_last_error_reason, timestamp, properties.marque_last_error_reason IS NOT NULL AND properties.marque_last_error_reason != '') AS last_error_reason
FROM events
WHERE event = 'marque_worker_heartbeat'
  AND properties.marque_site = 'site.example'
  AND properties.marque_environment = 'production'
  AND timestamp >= now() - INTERVAL 14 DAY
GROUP BY worker_id
ORDER BY last_heartbeat DESC, worker_id ASC
LIMIT 50;

-- serving_latency_over_time
-- Processing time · site.example (production)
SELECT
  toStartOfDay(timestamp) AS day,
  round(quantileExact(0.5)(toInt64OrNull(toString(properties.marque_processing_us))) / 1000.0, 2) AS p50_processing_ms,
  round(quantileExact(0.95)(toInt64OrNull(toString(properties.marque_processing_us))) / 1000.0, 2) AS p95_processing_ms,
  quantileExact(0.5)(toInt64OrNull(toString(properties.marque_processing_us))) AS p50_processing_us,
  quantileExact(0.95)(toInt64OrNull(toString(properties.marque_processing_us))) AS p95_processing_us,
  count() AS measured_requests,
  countIf(toInt64OrNull(toString(properties.marque_processing_us)) = 0) AS zero_us_samples
FROM events
WHERE event = 'marque_reader_response'
  AND properties.marque_site = 'site.example'
  AND properties.marque_environment = 'production'
  AND coalesce(toString(properties.marque_processing_measured), 'false') = 'true'
  AND toInt64OrNull(toString(properties.marque_processing_us)) IS NOT NULL
  AND toInt64OrNull(toString(properties.marque_processing_us)) >= 0
  AND timestamp >= now() - INTERVAL 14 DAY
GROUP BY day
ORDER BY day ASC
LIMIT 1000;

-- serving_latency_by_scope
-- Latency by region · site.example (production)
SELECT
  properties.marque_adapter AS adapter,
  properties.marque_result AS scope,
  coalesce(nullIf(toString(properties.marque_format), ''), '(unreported)') AS format,
  coalesce(nullIf(toString(properties.marque_region), ''), '(unreported)') AS region,
  count() AS measured_requests,
  countIf(toInt64OrNull(toString(properties.marque_processing_us)) = 0) AS zero_us_samples,
  round(quantileExact(0.5)(toInt64OrNull(toString(properties.marque_processing_us))) / 1000.0, 2) AS p50_processing_ms,
  round(quantileExact(0.95)(toInt64OrNull(toString(properties.marque_processing_us))) / 1000.0, 2) AS p95_processing_ms,
  quantileExact(0.5)(toInt64OrNull(toString(properties.marque_processing_us))) AS p50_processing_us,
  quantileExact(0.95)(toInt64OrNull(toString(properties.marque_processing_us))) AS p95_processing_us
FROM events
WHERE event = 'marque_reader_response'
  AND properties.marque_site = 'site.example'
  AND properties.marque_environment = 'production'
  AND coalesce(toString(properties.marque_processing_measured), 'false') = 'true'
  AND toInt64OrNull(toString(properties.marque_processing_us)) IS NOT NULL
  AND toInt64OrNull(toString(properties.marque_processing_us)) >= 0
  AND timestamp >= now() - INTERVAL 14 DAY
GROUP BY adapter, scope, format, region
ORDER BY measured_requests DESC, adapter ASC, scope ASC, format ASC, region ASC
LIMIT 50;

-- telemetry_coverage_by_version
-- Measurement coverage · site.example (production)
SELECT
  if(coalesce(toString(properties.marque_metrics_schema), '') = 'marque.metrics.v1', 'v1+metrics', 'base_v1') AS event_version,
  properties.marque_adapter AS adapter,
  properties.marque_result AS scope,
  coalesce(nullIf(toString(properties.marque_format), ''), '(unreported)') AS format,
  coalesce(nullIf(toString(properties.marque_region), ''), '(unreported)') AS region,
  count() AS requests,
  countIf(coalesce(toString(properties.marque_processing_measured), 'false') = 'true' AND toInt64OrNull(toString(properties.marque_processing_us)) IS NOT NULL AND toInt64OrNull(toString(properties.marque_processing_us)) >= 0) AS latency_measured,
  count() - countIf(coalesce(toString(properties.marque_processing_measured), 'false') = 'true' AND toInt64OrNull(toString(properties.marque_processing_us)) IS NOT NULL AND toInt64OrNull(toString(properties.marque_processing_us)) >= 0) AS latency_unmeasured,
  countIf(properties.marque_result IN ('compact', 'original') AND coalesce(toString(properties.marque_compressed_bytes_estimated), 'false') = 'true') AS compressed_estimated,
  countIf(properties.marque_result IN ('compact', 'original')) - countIf(properties.marque_result IN ('compact', 'original') AND coalesce(toString(properties.marque_compressed_bytes_estimated), 'false') = 'true') AS compressed_unestimated
FROM events
WHERE event = 'marque_reader_response'
  AND properties.marque_site = 'site.example'
  AND properties.marque_environment = 'production'
  AND timestamp >= now() - INTERVAL 14 DAY
GROUP BY event_version, adapter, scope, format, region
ORDER BY requests DESC, event_version ASC, adapter ASC, scope ASC, format ASC, region ASC
LIMIT 50;

-- estimated_compressed_savings_totals
-- Savings by format · site.example (production)
SELECT
  coalesce(nullIf(toString(properties.marque_compression), ''), '(unestimated)') AS encoding,
  coalesce(nullIf(toString(properties.marque_format), ''), '(unreported)') AS format,
  count() AS delivered_responses,
  countIf(coalesce(toString(properties.marque_compressed_bytes_estimated), 'false') = 'true') AS estimated_responses,
  countIf(coalesce(toString(properties.marque_compressed_bytes_estimated), 'false') != 'true') AS unestimated_responses,
  sumIf(toInt64OrZero(toString(properties.marque_compressed_bytes_before)), coalesce(toString(properties.marque_compressed_bytes_estimated), 'false') = 'true') AS est_compressed_bytes_before,
  sumIf(toInt64OrZero(toString(properties.marque_compressed_bytes_after)), coalesce(toString(properties.marque_compressed_bytes_estimated), 'false') = 'true') AS est_compressed_bytes_after,
  sumIf(toInt64OrZero(toString(properties.marque_compressed_bytes_saved)), coalesce(toString(properties.marque_compressed_bytes_estimated), 'false') = 'true') AS est_compressed_bytes_saved,
  round(100.0 * sumIf(toInt64OrZero(toString(properties.marque_compressed_bytes_saved)), coalesce(toString(properties.marque_compressed_bytes_estimated), 'false') = 'true') / nullIf(sumIf(toInt64OrZero(toString(properties.marque_compressed_bytes_before)), coalesce(toString(properties.marque_compressed_bytes_estimated), 'false') = 'true'), 0), 1) AS est_percent_saved
FROM events
WHERE event = 'marque_reader_response'
  AND properties.marque_site = 'site.example'
  AND properties.marque_environment = 'production'
  AND properties.marque_result IN ('compact', 'original')
  AND timestamp >= now() - INTERVAL 14 DAY
GROUP BY encoding, format
ORDER BY est_compressed_bytes_saved DESC, encoding ASC, format ASC
LIMIT 50;

-- estimated_compressed_savings_by_page
-- Savings by page · site.example (production)
SELECT
  properties.marque_page AS page,
  properties.marque_compression AS encoding,
  coalesce(nullIf(toString(properties.marque_format), ''), '(unreported)') AS format,
  count() AS estimated_responses,
  sum(toInt64OrZero(toString(properties.marque_compressed_bytes_before))) AS est_compressed_bytes_before,
  sum(toInt64OrZero(toString(properties.marque_compressed_bytes_after))) AS est_compressed_bytes_after,
  sum(toInt64OrZero(toString(properties.marque_compressed_bytes_saved))) AS est_compressed_bytes_saved,
  round(100.0 * sum(toInt64OrZero(toString(properties.marque_compressed_bytes_saved))) / nullIf(sum(toInt64OrZero(toString(properties.marque_compressed_bytes_before))), 0), 1) AS est_percent_saved
FROM events
WHERE event = 'marque_reader_response'
  AND properties.marque_site = 'site.example'
  AND properties.marque_environment = 'production'
  AND coalesce(toString(properties.marque_compressed_bytes_estimated), 'false') = 'true'
  AND properties.marque_compression IN ('br', 'gzip')
  AND timestamp >= now() - INTERVAL 14 DAY
GROUP BY page, encoding, format
ORDER BY est_compressed_bytes_saved DESC, page ASC, encoding ASC, format ASC
LIMIT 50;

-- action_exposures_by_format
-- Actions shown · site.example (production)
SELECT
  properties.marque_action AS action,
  properties.marque_format AS format,
  count() AS exposures,
  uniqExact(properties.marque_page) AS pages,
  max(timestamp) AS last_seen
FROM events
WHERE event = 'marque_action'
  AND properties.marque_site = 'site.example'
  AND properties.marque_environment = 'production'
  AND properties.marque_action_stage = 'exposure'
  AND timestamp >= now() - INTERVAL 14 DAY
GROUP BY action, format
ORDER BY exposures DESC, action ASC, format ASC
LIMIT 1000;

-- action_invocations
-- Action calls · site.example (production)
SELECT
  properties.marque_action AS action,
  count() AS invocations,
  max(timestamp) AS last_seen
FROM events
WHERE event = 'marque_action'
  AND properties.marque_site = 'site.example'
  AND properties.marque_environment = 'production'
  AND properties.marque_action_stage = 'invocation'
  AND timestamp >= now() - INTERVAL 14 DAY
GROUP BY action
ORDER BY invocations DESC, action ASC
LIMIT 1000;

-- action_outcomes_by_result
-- Action results · site.example (production)
SELECT
  properties.marque_action AS action,
  properties.marque_action_outcome AS outcome,
  count() AS outcomes,
  max(timestamp) AS last_seen
FROM events
WHERE event = 'marque_action'
  AND properties.marque_site = 'site.example'
  AND properties.marque_environment = 'production'
  AND properties.marque_action_stage = 'outcome'
  AND timestamp >= now() - INTERVAL 14 DAY
GROUP BY action, outcome
ORDER BY outcomes DESC, action ASC, outcome ASC
LIMIT 1000;

-- action_conversions
-- Action conversions · site.example (production)
SELECT
  properties.marque_action AS action,
  count() AS conversions,
  max(timestamp) AS last_seen
FROM events
WHERE event = 'marque_action'
  AND properties.marque_site = 'site.example'
  AND properties.marque_environment = 'production'
  AND properties.marque_action_stage = 'conversion'
  AND timestamp >= now() - INTERVAL 14 DAY
GROUP BY action
ORDER BY conversions DESC, action ASC
LIMIT 1000;

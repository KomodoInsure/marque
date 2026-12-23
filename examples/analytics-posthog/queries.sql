-- Marque reader delivery: standalone HogQL queries
-- Site: site.example   Environment: production   Range: last 14 days
-- Generated from marque.posthog_dashboard.v1 by examples/analytics-posthog/provision-dashboard.mjs. Do not edit.
-- Run one statement at a time, with `hog query check` or `hog query run`.

-- reader_requests_over_time
-- Marque [site.example/production] Reader Requests Over Time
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
-- Marque [site.example/production] Top Enrolled Pages
SELECT
  properties.marque_page AS page,
  count() AS requests,
  countIf(properties.marque_result IN ('compact', 'original')) AS delivered,
  countIf(properties.marque_result = 'compact') AS compact,
  countIf(properties.marque_result = 'original') AS original,
  countIf(properties.marque_result = 'error') AS errors,
  round(100.0 * countIf(properties.marque_result = 'compact') / nullIf(countIf(properties.marque_result IN ('compact', 'original')), 0), 1) AS compact_rate_pct,
  sumIf(toInt64OrZero(toString(properties.marque_html_bytes_saved)), coalesce(toString(properties.marque_bytes_measured), 'false') = 'true') AS bytes_saved
FROM events
WHERE event = 'marque_reader_response'
  AND properties.marque_site = 'site.example'
  AND properties.marque_environment = 'production'
  AND timestamp >= now() - INTERVAL 14 DAY
GROUP BY page
ORDER BY requests DESC, page ASC
LIMIT 50;

-- compact_rate_over_time
-- Marque [site.example/production] Compact Share Over Time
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
-- Marque [site.example/production] Original Responses & Reasons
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
-- Marque [site.example/production] Decoded HTML Bytes Saved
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
-- Marque [site.example/production] Reader Serving Errors by Reason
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
-- Marque [site.example/production] Outbox Worker Health & Delivery Issues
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

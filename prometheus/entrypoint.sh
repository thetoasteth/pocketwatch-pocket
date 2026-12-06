#!/bin/sh
# PocketWatch Prometheus entrypoint: renders /tmp/prometheus.yml from runtime
# environment variables, then execs Prometheus with bounded TSDB retention.

set -eu

CONFIG_PATH="${PROMETHEUS_CONFIG_PATH:-/tmp/prometheus.yml}"

/usr/local/bin/render-config.sh "$CONFIG_PATH"

exec /bin/prometheus \
  "--config.file=${CONFIG_PATH}" \
  "--storage.tsdb.path=/prometheus" \
  "--storage.tsdb.retention.time=30d" \
  "--storage.tsdb.retention.size=2GB" \
  "--web.listen-address=0.0.0.0:9090" \
  "$@"

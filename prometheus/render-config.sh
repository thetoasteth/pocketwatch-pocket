#!/bin/sh
# Generates a Prometheus configuration file from PocketWatch runtime variables.
# Pure POSIX sh — no external dependencies, safe for BusyBox/Alpine/macOS/Linux.
#
# Usage:
#   render-config.sh [OUTPUT_PATH]
#
# If OUTPUT_PATH is omitted or "-", writes to stdout.
# Exits non-zero with a clear error message on invalid configuration values.

set -eu
export LC_ALL=C

OUT_PATH="${1:-}"

NL='
'
CR=$(printf '\r')
TAB=$(printf '\t')

die() {
  printf 'pocketwatch prometheus config error: %s\n' "$1" >&2
  exit 1
}

# Trims leading and trailing spaces/tabs only; assigns result to TRIMMED.
trim_ws() {
  _v=$1
  while :; do
    case "$_v" in
      ' '*|"$TAB"*) _v=${_v#?} ;;
      *) break ;;
    esac
  done
  while :; do
    case "$_v" in
      *' '|*"$TAB") _v=${_v%?} ;;
      *) break ;;
    esac
  done
  TRIMMED=$_v
}

# Strips leading zeros; assigns result to STRIPPED (empty string if all zeros).
strip_leading_zeros() {
  _z=$1
  while :; do
    case "$_z" in
      0*) _z=${_z#0} ;;
      *) break ;;
    esac
  done
  STRIPPED=$_z
}

check_no_newlines_or_cr() {
  _name=$1
  _val=$2
  case "$_val" in
    *"$NL"*|*"$CR"*)
      die "$_name must not contain newline or carriage return characters"
      ;;
  esac
}

validate_scrape_interval() {
  _raw=$1
  check_no_newlines_or_cr "SCRAPE_INTERVAL" "$_raw"
  trim_ws "$_raw"
  if [ -z "$TRIMMED" ]; then
    SCRAPE_INTERVAL_VAL="15s"
    SCRAPE_TIMEOUT_VAL="10s"
    return 0
  fi

  _val=$TRIMMED
  case "$_val" in
    *ms)
      _num=${_val%ms}
      _unit="ms"
      ;;
    *s)
      _num=${_val%s}
      _unit="s"
      ;;
    *m)
      _num=${_val%m}
      _unit="m"
      ;;
    *h)
      _num=${_val%h}
      _unit="h"
      ;;
    *)
      die "SCRAPE_INTERVAL ('$_val') must be a valid duration ending in ms, s, m, or h (e.g. 15s)"
      ;;
  esac

  case "$_num" in
    ''|*[!0-9]*)
      die "SCRAPE_INTERVAL ('$_val') must be a positive integer duration (e.g. 15s)"
      ;;
  esac

  # Strip leading zeros for numeric comparisons.
  strip_leading_zeros "$_num"
  _n=$STRIPPED
  if [ -z "$_n" ]; then
    die "SCRAPE_INTERVAL ('$_val') must be greater than zero"
  fi

  SCRAPE_INTERVAL_VAL="${_n}${_unit}"

  # Keep scrape_timeout <= scrape_interval so Prometheus never rejects short intervals.
  case "$_unit" in
    ms)
      if [ "$_n" -lt 10000 ]; then
        SCRAPE_TIMEOUT_VAL="${_n}ms"
      else
        SCRAPE_TIMEOUT_VAL="10s"
      fi
      ;;
    s)
      if [ "$_n" -lt 10 ]; then
        SCRAPE_TIMEOUT_VAL="${_n}s"
      else
        SCRAPE_TIMEOUT_VAL="10s"
      fi
      ;;
    m|h)
      SCRAPE_TIMEOUT_VAL="10s"
      ;;
  esac
}

validate_node_label() {
  _raw=$1
  check_no_newlines_or_cr "NODE_LABEL" "$_raw"
  trim_ws "$_raw"
  if [ -z "$TRIMMED" ]; then
    NODE_LABEL_VAL="local-validator"
    return 0
  fi

  case "$TRIMMED" in
    *[!A-Za-z0-9._\ -]*)
      die "NODE_LABEL ('$TRIMMED') may only contain letters, digits, spaces, '.', '_', and '-'"
      ;;
  esac

  if [ "${#TRIMMED}" -gt 64 ]; then
    die "NODE_LABEL must be at most 64 characters"
  fi

  NODE_LABEL_VAL=$TRIMMED
}

validate_port() {
  _var=$1
  _port=$2
  case "$_port" in
    ''|*[!0-9]*)
      die "$_var has an invalid port '$_port'"
      ;;
  esac
  # Prevent huge numbers overflowing shell arithmetic.
  if [ "${#_port}" -gt 5 ]; then
    die "$_var port '$_port' must be between 1 and 65535"
  fi
  strip_leading_zeros "$_port"
  _p=$STRIPPED
  if [ -z "$_p" ] || [ "$_p" -lt 1 ] || [ "$_p" -gt 65535 ]; then
    die "$_var port '$_port' must be between 1 and 65535"
  fi
}

# Parses and validates an HTTP/HTTPS metrics URL.
# Sets PARSED_SCHEME, PARSED_TARGET, PARSED_PATH.
# Returns 1 (no error) if the variable is empty, 0 if populated and valid.
parse_metrics_url() {
  _var=$1
  _raw=$2

  check_no_newlines_or_cr "$_var" "$_raw"
  trim_ws "$_raw"

  if [ -z "$TRIMMED" ]; then
    PARSED_SCHEME=""
    PARSED_TARGET=""
    PARSED_PATH=""
    return 1
  fi

  _url=$TRIMMED

  case "$_url" in
    *' '*|*"$TAB"*)
      die "$_var must not contain whitespace"
      ;;
    *'#'*)
      die "$_var must not contain a URL fragment ('#')"
      ;;
    *'?'*)
      die "$_var must not contain query parameters ('?')"
      ;;
    *"'"*|*'"'*|*'\\'*)
      die "$_var contains disallowed quote or backslash characters"
      ;;
  esac

  case "$_url" in
    http://*)
      PARSED_SCHEME="http"
      _rest=${_url#http://}
      ;;
    https://*)
      PARSED_SCHEME="https"
      _rest=${_url#https://}
      ;;
    *)
      die "$_var must start with http:// or https://"
      ;;
  esac

  if [ -z "$_rest" ]; then
    die "$_var is missing a host"
  fi

  case "$_rest" in
    */*)
      _authority=${_rest%%/*}
      _path="/${_rest#*/}"
      ;;
    *)
      _authority=$_rest
      _path="/metrics"
      ;;
  esac

  if [ -z "$_authority" ]; then
    die "$_var is missing a host"
  fi

  case "$_authority" in
    *@*)
      die "$_var must not contain credentials ('@')"
      ;;
  esac

  # Validate authority: IPv6 [addr] / [addr]:port or host / host:port
  case "$_authority" in
    \[*)
      case "$_authority" in
        *\]*)
          _inner=${_authority#\[}
          _inner=${_inner%%\]*}
          _after=${_authority#*\]}
          ;;
        *)
          die "$_var has an unclosed IPv6 bracket"
          ;;
      esac
      if [ -z "$_inner" ]; then
        die "$_var has an empty IPv6 address"
      fi
      case "$_inner" in
        *:*) ;;
        *) die "$_var has an invalid IPv6 address '[$_inner]'" ;;
      esac
      case "$_inner" in
        *[!0-9A-Fa-f:.]*)
          die "$_var has invalid characters in IPv6 address '[$_inner]'"
          ;;
      esac
      if [ -n "$_after" ]; then
        case "$_after" in
          :*)
            validate_port "$_var" "${_after#:}"
            ;;
          *)
            die "$_var has invalid characters after IPv6 address"
            ;;
        esac
      fi
      ;;
    *)
      case "$_authority" in
        *:*:*)
          die "$_var has multiple ':' characters (wrap IPv6 addresses in brackets, e.g. http://[::1]:5054/metrics)"
          ;;
        *:*)
          _host=${_authority%%:*}
          _port=${_authority#*:}
          validate_port "$_var" "$_port"
          ;;
        *)
          _host=$_authority
          ;;
      esac

      if [ -z "$_host" ]; then
        die "$_var is missing a hostname or IP address"
      fi
      case "$_host" in
        *[!A-Za-z0-9.-]*|.*|*.|-*|*-|*..*)
          die "$_var has an invalid hostname or IP '$_host'"
          ;;
      esac
      ;;
  esac

  # Validate path
  case "$_path" in
    /*) ;;
    *) die "$_var has an invalid metrics path '$_path'" ;;
  esac
  case "$_path" in
    *[!A-Za-z0-9/._~%+-]*)
      die "$_var has disallowed characters in path '$_path'"
      ;;
  esac

  PARSED_TARGET=$_authority
  PARSED_PATH=$_path
  return 0
}

emit_scrape_job() {
  _job=$1
  _component=$2
  _scheme=$3
  _target=$4
  _path=$5

  cat <<EOF
  - job_name: '${_job}'
    scheme: '${_scheme}'
    metrics_path: '${_path}'
    static_configs:
      - targets:
          - '${_target}'
        labels:
          node: '${NODE_LABEL_VAL}'
          component: '${_component}'
EOF
}

validate_scrape_interval "${SCRAPE_INTERVAL:-}"
validate_node_label "${NODE_LABEL:-}"

generate_yaml() {
  cat <<EOF
global:
  scrape_interval: ${SCRAPE_INTERVAL_VAL}
  scrape_timeout: ${SCRAPE_TIMEOUT_VAL}
  evaluation_interval: ${SCRAPE_INTERVAL_VAL}

scrape_configs:
EOF

  # Always scrape Prometheus itself so the instance boots cleanly before targets are added.
  emit_scrape_job "prometheus" "prometheus" "http" "127.0.0.1:9090" "/metrics"

  if parse_metrics_url "EL_METRICS_URL" "${EL_METRICS_URL:-}"; then
    emit_scrape_job "execution" "execution" "$PARSED_SCHEME" "$PARSED_TARGET" "$PARSED_PATH"
  fi

  if parse_metrics_url "CL_METRICS_URL" "${CL_METRICS_URL:-}"; then
    emit_scrape_job "consensus" "consensus" "$PARSED_SCHEME" "$PARSED_TARGET" "$PARSED_PATH"
  fi

  if parse_metrics_url "VC_METRICS_URL" "${VC_METRICS_URL:-}"; then
    emit_scrape_job "validator" "validator" "$PARSED_SCHEME" "$PARSED_TARGET" "$PARSED_PATH"
  fi

  if parse_metrics_url "NODE_EXPORTER_URL" "${NODE_EXPORTER_URL:-}"; then
    emit_scrape_job "node_exporter" "host" "$PARSED_SCHEME" "$PARSED_TARGET" "$PARSED_PATH"
  fi

  if parse_metrics_url "MEV_BOOST_METRICS_URL" "${MEV_BOOST_METRICS_URL:-}"; then
    emit_scrape_job "mev_boost" "mev-boost" "$PARSED_SCHEME" "$PARSED_TARGET" "$PARSED_PATH"
  fi
}

if [ -z "$OUT_PATH" ] || [ "$OUT_PATH" = "-" ]; then
  generate_yaml
else
  _tmp="${OUT_PATH}.tmp.$$"
  if generate_yaml > "$_tmp"; then
    mv "$_tmp" "$OUT_PATH"
  else
    rm -f "$_tmp"
    exit 1
  fi
fi

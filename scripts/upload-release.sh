#!/usr/bin/env bash
# SPDX-FileCopyrightText: spike0en
# SPDX-License-Identifier: MIT

set -euo pipefail

: "${GH_TOKEN:?GH_TOKEN is required}"
: "${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required}"
: "${GITHUB_SHA:?GITHUB_SHA is required}"
: "${RELEASE_TAG:?RELEASE_TAG is required}"
: "${RELEASE_NAME:?RELEASE_NAME is required}"
RELEASE_BODY="${RELEASE_BODY:-}"
ASSETS_DIR="${ASSETS_DIR:-out}"

AUTH_CFG=$(mktemp)
chmod 600 "$AUTH_CFG"
printf 'header = "Authorization: Bearer %s"\n' "$GH_TOKEN" > "$AUTH_CFG"
PROBE_SPEED_FILE=$(mktemp)
trap 'rm -f "$AUTH_CFG" "$PROBE_SPEED_FILE"' EXIT

API="https://api.github.com/repos/${GITHUB_REPOSITORY}/releases"
PAYLOAD=$(jq -n \
  --arg tag "$RELEASE_TAG" \
  --arg target "$GITHUB_SHA" \
  --arg name "$RELEASE_NAME" \
  --arg body "$RELEASE_BODY" \
  '{tag_name: $tag, target_commitish: $target, name: $name, body: $body}')

RESP=$(curl -sS -K "$AUTH_CFG" -w "\n%{http_code}" -X POST "$API" \
  -H "Accept: application/vnd.github+json" \
  -H "X-GitHub-Api-Version: 2022-11-28" \
  -d "$PAYLOAD")
CODE=$(printf '%s\n' "$RESP" | tail -n1)
BODY_JSON=$(printf '%s\n' "$RESP" | sed '$d')

if [ "$CODE" = "422" ]; then
  echo "Release for tag '$RELEASE_TAG' already exists; fetching existing release..."
  BODY_JSON=$(curl -fsSL -K "$AUTH_CFG" "${API}/tags/${RELEASE_TAG}" \
    -H "Accept: application/vnd.github+json" \
    -H "X-GitHub-Api-Version: 2022-11-28")
  EXISTING_RELEASE_ID=$(printf '%s' "$BODY_JSON" | jq -r '.id')
  PATCH_PAYLOAD=$(jq -n --arg name "$RELEASE_NAME" --arg body "$RELEASE_BODY" '{name: $name, body: $body}')
  BODY_JSON=$(curl -fsSL -K "$AUTH_CFG" -X PATCH "${API}/${EXISTING_RELEASE_ID}" \
    -H "Accept: application/vnd.github+json" \
    -H "X-GitHub-Api-Version: 2022-11-28" \
    -d "$PATCH_PAYLOAD")
elif [ "$CODE" -lt 200 ] || [ "$CODE" -ge 300 ]; then
  echo "Failed to create release (HTTP $CODE): $BODY_JSON" >&2
  exit 1
fi

UPLOAD_URL=$(printf '%s' "$BODY_JSON" | jq -r '.upload_url' | sed 's/{?name,label}$//')
RELEASE_ID=$(printf '%s' "$BODY_JSON" | jq -r '.id')
if [ -z "$UPLOAD_URL" ] || [ "$UPLOAD_URL" = "null" ]; then
  echo "Missing upload_url in release response" >&2
  exit 1
fi

EXISTING_ASSETS=$(curl -fsSL -K "$AUTH_CFG" "${API}/${RELEASE_ID}/assets?per_page=100" \
  -H "Accept: application/vnd.github+json" \
  -H "X-GitHub-Api-Version: 2022-11-28" || echo '[]')

asset_matches_remote() {
  local file="$1"
  local name
  name="$(basename "$file")"
  local remote_digest
  remote_digest=$(printf '%s' "$EXISTING_ASSETS" \
    | jq -r --arg n "$name" '.[] | select(.name == $n and .state == "uploaded") | .digest // empty' \
    | head -n1)
  if [ -z "$remote_digest" ] || [[ "$remote_digest" != sha256:* ]]; then
    return 1
  fi
  local local_sha
  local_sha=$(sha256sum "$file" | awk '{print $1}')
  [ "$remote_digest" = "sha256:${local_sha}" ]
}

delete_existing_asset() {
  local name="$1"
  local ids
  ids=$(curl -fsSL -K "$AUTH_CFG" "${API}/${RELEASE_ID}/assets?per_page=100" \
    -H "Accept: application/vnd.github+json" \
    -H "X-GitHub-Api-Version: 2022-11-28" \
    | jq -r --arg n "$name" '.[] | select(.name == $n) | .id' || true)
  local asset_id
  for asset_id in $ids; do
    [ -n "$asset_id" ] || continue
    echo "[upload] Removing existing or partial asset $name (id $asset_id)..."
    curl -fsSL -K "$AUTH_CFG" -X DELETE "${API}/assets/${asset_id}" \
      -H "Accept: application/vnd.github+json" \
      -H "X-GitHub-Api-Version: 2022-11-28" >/dev/null || true
  done
}

upload_one() {
  local file="$1"
  local speed_file="${2:-}"
  local name
  name="$(basename "$file")"
  local enc_name
  enc_name=$(jq -rn --arg s "$name" '$s|@uri')
  local resp_file
  resp_file=$(mktemp)

  for attempt in 1 2 3; do
    delete_existing_asset "$name"
    echo "[upload] $name (attempt $attempt)..."
    local metrics=""
    local curl_rc=0
    metrics=$(curl -sS -K "$AUTH_CFG" --connect-timeout 30 --speed-limit 10240 --speed-time 120 \
      -X POST "${UPLOAD_URL}?name=${enc_name}" \
      -H "Accept: application/vnd.github+json" \
      -H "X-GitHub-Api-Version: 2022-11-28" \
      -H "Content-Type: application/octet-stream" \
      --upload-file "${file}" \
      -o "$resp_file" \
      -w '%{http_code} %{speed_upload}') || curl_rc=$?

    local http_code="${metrics%% *}"
    local speed_raw="${metrics#* }"
    local speed_bps="${speed_raw%%.*}"
    if ! [[ "$speed_bps" =~ ^[0-9]+$ ]]; then
      speed_bps=0
    fi

    if [ "$curl_rc" -eq 0 ] && [[ "$http_code" =~ ^[0-9]+$ ]] && [ "$http_code" -ge 200 ] && [ "$http_code" -lt 300 ]; then
      local speed_mib
      speed_mib=$(awk -v bps="$speed_bps" 'BEGIN { printf "%.2f", bps / 1048576.0 }')
      echo "[upload] Done: $name (${speed_mib} MiB/s)"
      if [ -n "$speed_file" ] && [ "$speed_bps" -gt 0 ]; then
        printf '%s\n' "$speed_bps" > "$speed_file"
      fi
      rm -f "$resp_file"
      return 0
    fi

    echo "[upload] Retry $attempt failed for $name (curl_rc=${curl_rc}, http=${http_code:-none}): $(head -c 300 "$resp_file" 2>/dev/null || true)" >&2
    sleep $((attempt * 5))
  done
  rm -f "$resp_file"
  echo "[upload] Failed after 3 attempts: $name" >&2
  return 1
}

mapfile -t ASSETS < <(ls -1S "${ASSETS_DIR}"/* 2>/dev/null || true)
if [ ${#ASSETS[@]} -eq 0 ]; then
  echo "No release assets found in ${ASSETS_DIR}/" >&2
  exit 1
fi

LARGE_THRESHOLD_BYTES=$((500 * 1024 * 1024))
SMALL_TODO=()
LARGE_TODO=()
for asset in "${ASSETS[@]}"; do
  if asset_matches_remote "$asset"; then
    echo "[upload] Skip (sha256 matches): $(basename "$asset")"
    continue
  fi
  asset_size=$(stat -c%s "$asset")
  if [ "$asset_size" -gt "$LARGE_THRESHOLD_BYTES" ]; then
    LARGE_TODO+=("$asset")
  else
    SMALL_TODO+=("$asset")
  fi
done

if [ ${#SMALL_TODO[@]} -eq 0 ] && [ ${#LARGE_TODO[@]} -eq 0 ]; then
  echo "[upload] All release assets already match remote sha256."
  exit 0
fi

FAILED=0
if [ ${#SMALL_TODO[@]} -gt 0 ]; then
  echo "[upload] Probing upload speed with $(basename "${SMALL_TODO[0]}")..."
  if ! upload_one "${SMALL_TODO[0]}" "$PROBE_SPEED_FILE"; then
    FAILED=1
  fi
fi

if [ ${#SMALL_TODO[@]} -gt 1 ]; then
  SMALL_PAR=4
  PIDS=()
  for asset in "${SMALL_TODO[@]:1}"; do
    upload_one "$asset" &
    PIDS+=($!)
    while [ "$(jobs -rp | wc -l)" -ge "$SMALL_PAR" ]; do
      sleep 0.5
    done
  done
  for pid in "${PIDS[@]}"; do
    if ! wait "$pid"; then
      FAILED=1
    fi
  done
fi

if [ "$FAILED" -ne 0 ]; then
  echo "One or more small asset uploads failed." >&2
  exit 1
fi

if [ ${#LARGE_TODO[@]} -gt 0 ]; then
  MEASURED_BPS=$(cat "$PROBE_SPEED_FILE" 2>/dev/null || true)
  if ! [[ "$MEASURED_BPS" =~ ^[0-9]+$ ]]; then
    MEASURED_BPS=0
  fi

  LARGE_START_IDX=0
  if [ "$MEASURED_BPS" -eq 0 ] && [ ${#LARGE_TODO[@]} -gt 1 ]; then
    echo "[upload] Probing upload speed with $(basename "${LARGE_TODO[0]}")..."
    if ! upload_one "${LARGE_TODO[0]}" "$PROBE_SPEED_FILE"; then
      echo "Initial large asset upload failed." >&2
      exit 1
    fi
    LARGE_START_IDX=1
    MEASURED_BPS=$(cat "$PROBE_SPEED_FILE" 2>/dev/null || true)
    if ! [[ "$MEASURED_BPS" =~ ^[0-9]+$ ]]; then
      MEASURED_BPS=0
    fi
  fi

  if [ "$MEASURED_BPS" -ge 20971520 ]; then
    LARGE_PAR=3
  elif [ "$MEASURED_BPS" -ge 8388608 ]; then
    LARGE_PAR=2
  else
    LARGE_PAR=1
  fi
  MEASURED_MIB=$(awk -v bps="$MEASURED_BPS" 'BEGIN { printf "%.2f", bps / 1048576.0 }')
  REMAINING_LARGE=("${LARGE_TODO[@]:$LARGE_START_IDX}")
  if [ ${#REMAINING_LARGE[@]} -gt 0 ]; then
    echo "[upload] Measured GitHub upload speed: ${MEASURED_MIB} MiB/s -> LARGE_PAR=${LARGE_PAR} for ${#REMAINING_LARGE[@]} large asset(s)"
    PIDS=()
    for asset in "${REMAINING_LARGE[@]}"; do
      upload_one "$asset" &
      PIDS+=($!)
      while [ "$(jobs -rp | wc -l)" -ge "$LARGE_PAR" ]; do
        sleep 0.5
      done
    done
    for pid in "${PIDS[@]}"; do
      if ! wait "$pid"; then
        FAILED=1
      fi
    done
  fi
fi

if [ "$FAILED" -ne 0 ]; then
  echo "One or more asset uploads failed." >&2
  exit 1
fi

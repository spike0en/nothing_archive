#!/bin/bash
#
# SPDX-FileCopyrightText: luk1337
# SPDX-License-Identifier: MIT
#
# Modified by: spike0en

set -euo pipefail
ORIGINAL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# Clamp thread allocation to prevent memory exhaustion and I/O thrashing on large nodes
DETECTED_CORES=$(nproc)
CORES=$((DETECTED_CORES > 44 ? 44 : DETECTED_CORES))
echo "Detected $DETECTED_CORES CPU cores, using $CORES cores for parallel processing"

ARIA2C_CONNECTIONS=16
COMPRESSION_THREADS=$CORES

# Prevent OOM on high-core hosts: zstd at window_log 25 needs ~512 MiB per worker.
if [ -r /proc/meminfo ]; then
    AVAIL_MIB=$(awk '/^MemAvailable:/ { printf "%d", $2 / 1024 }' /proc/meminfo)
    if [[ "$AVAIL_MIB" =~ ^[0-9]+$ ]] && [ "$AVAIL_MIB" -gt 0 ]; then
        RAM_LIMITED_THREADS=$((AVAIL_MIB / 512))
        [ "$RAM_LIMITED_THREADS" -lt 1 ] && RAM_LIMITED_THREADS=1
        if [ "$COMPRESSION_THREADS" -gt "$RAM_LIMITED_THREADS" ]; then
            COMPRESSION_THREADS=$RAM_LIMITED_THREADS
        fi
    fi
fi

echo "Thread allocation - ARIA2C: $ARIA2C_CONNECTIONS, EXTRACT: $CORES, ZSTD: $COMPRESSION_THREADS"

OTA_EXTRACTOR_MANIFEST="$ORIGINAL_DIR/tools/ota_extractor/Cargo.toml"
OTA_EXTRACTOR_BIN="${OTA_EXTRACTOR:-$ORIGINAL_DIR/tools/ota_extractor/target/release/ota_extractor}"

if [ ! -x "$OTA_EXTRACTOR_BIN" ] && command -v ota_extractor >/dev/null 2>&1; then
    OTA_EXTRACTOR_BIN="$(command -v ota_extractor)"
fi

if [ ! -x "$OTA_EXTRACTOR_BIN" ]; then
    if ! command -v cargo >/dev/null 2>&1; then
        echo "Error: cargo is required to build ota_extractor from $OTA_EXTRACTOR_MANIFEST" >&2
        exit 1
    fi
    echo "Building Rust ota_extractor..."
    cargo build --release --manifest-path "$OTA_EXTRACTOR_MANIFEST"
    OTA_EXTRACTOR_BIN="$ORIGINAL_DIR/tools/ota_extractor/target/release/ota_extractor"
fi
OTA_EXTRACTOR="$OTA_EXTRACTOR_BIN"

DEVICES_JSON="$ORIGINAL_DIR/scripts/devices.json"
OUTPUT_DIR="$ORIGINAL_DIR/out"

mkdir -p "$OUTPUT_DIR"

generate_metadata_notice() {
    cat << EOF
===================================================================
                     NOTHING ARCHIVE FIRMWARE
===================================================================
 Model:        $MODEL
 Build:        $TAG
 Source:       https://github.com/spike0en/nothing_archive
 Webpage:      https://nothingarchive.tech
===================================================================
 Notice:
 Firmware images are property of Nothing Technology Limited (OEM).
 OTA payload extraction, incremental update patching, partition
 image generation, and archiving provided by Nothing Archive.
 If redistributing or repacking these partition images, please
 retain this notice to credit the project.
===================================================================
EOF
}

download_with_gdown() {
    local url="$1"
    local out="${2:-ota.zip}"
    echo "Downloading with gdown: $url -> $out"
    gdown --fuzzy "$url" -O "$out"
}

download_with_aria2c() {
    local url="$1"
    local out="${2:-ota.zip}"
    echo "Downloading with aria2c using $ARIA2C_CONNECTIONS connections: $url -> $out"
    if ! aria2c -x$ARIA2C_CONNECTIONS -s$ARIA2C_CONNECTIONS --min-split-size=16M --connect-timeout=30 --timeout=60 --max-tries=5 --retry-wait=5 --summary-interval=0 "$url" -o "$out"; then
        echo "aria2c download failed. Cleaning up and falling back to curl..."
        rm -f "$out" "${out}.aria2"
        if ! curl --retry 3 --retry-delay 5 -fL -o "$out" "$url"; then
            echo "Error: curl download fallback failed." >&2
            exit 1
        fi
    fi
}

download_file() {
    local url="$1"
    local out="${2:-ota.zip}"
    echo "Processing URL: $url"
    if [[ "$url" == *"drive.google.com"* ]]; then
        download_with_gdown "$url" "$out"
    else
        download_with_aria2c "$url" "$out"
    fi
}

if [ $# -eq 0 ] || [ -z "${1:-}" ]; then
    echo "Error: No OTA URL provided." >&2
    exit 1
fi

read_ota_metadata() {
    local zip_file="${1:-ota.zip}"
    OTA_META_CONTENT="$(unzip -p "$zip_file" META-INF/com/android/metadata payload_properties.txt 2>/dev/null || true)"
    TAG="$(printf '%s\n' "$OTA_META_CONTENT" | awk -F= '/^POST_OTA_VERSION=/{print substr($0, index($0, "=") + 1); exit}')"
    FINGERPRINT="$(printf '%s\n' "$OTA_META_CONTENT" | awk -F= '/^post-build=/{print substr($0, index($0, "=") + 1); exit}')"
    [ -n "$TAG" ] || TAG="UnknownVersion"
    [ -n "$FINGERPRINT" ] || FINGERPRINT="InvalidFingerprint"
}

detect_model() {
    local detected_model="UnknownModel"
    local models
    # Sort longest-first so Pro variants match before their base prefix (e.g. FroggerPro before Frogger).
    models="$(jq -r '.devices | keys | sort_by(-length)[]' "$DEVICES_JSON")"

    if [ -z "$models" ]; then
        echo "Error: Could not read models from $DEVICES_JSON or jq is not installed." >&2
        echo "$detected_model"
        return
    fi

    if [ -n "${OTA_META_CONTENT:-}" ]; then
        local model
        for model in $models; do
            if printf '%s\n' "$OTA_META_CONTENT" | grep -qiE "(^|[^[:alnum:]])${model}([^[:alnum:]]|$)"; then
                detected_model="$model"
                echo "$detected_model"
                return
            fi
        done
    fi

    if [ -n "${FALLBACK_MODEL:-}" ]; then
        echo "Auto-detection failed. Using provided fallback model: $FALLBACK_MODEL" >&2
        echo "$FALLBACK_MODEL"
        return
    fi

    echo "$detected_model"
}

if [ ! -x "$OTA_EXTRACTOR" ]; then
    echo "Error: Extractor binary not executable at $OTA_EXTRACTOR" >&2
    exit 1
fi

URLS=("$@")
SKIP_LOGICAL="${SKIP_LOGICAL:-false}"
WORK_ROOT="$PWD"
DL_PID=""
HASH_TMP="$WORK_ROOT/.hashes.tmp"
cleanup_bg() {
    if [ -n "$DL_PID" ]; then
        kill "$DL_PID" 2>/dev/null || true
    fi
    rm -f "$WORK_ROOT/ota.zip" "$WORK_ROOT/ota_next.zip" "$WORK_ROOT/ota_next.zip.aria2" "$WORK_ROOT/ota.zip.aria2" "$HASH_TMP"
}
trap cleanup_bg EXIT

echo "Downloading initial OTA package..."
download_file "${URLS[0]}" "ota.zip"
echo "Download complete."

read_ota_metadata "ota.zip"
echo "Detecting device model..."
MODEL=$(detect_model)
echo "Detected model: $MODEL"

if [ "$MODEL" == "UnknownModel" ]; then
    echo "Error: Auto model detection has failed!" >&2
    exit 1
fi

echo "Fetching partition lists for model: $MODEL"

BOOT_PARTITIONS=$(jq -r --arg model "$MODEL" '.devices[$model].boot_partitions | join(" ")' "$DEVICES_JSON")
LOGICAL_PARTITIONS=$(jq -r --arg model "$MODEL" '.devices[$model].logical_partitions | join(" ")' "$DEVICES_JSON")

if [ -z "$BOOT_PARTITIONS" ] || [ "$BOOT_PARTITIONS" == "null" ] || [ -z "$LOGICAL_PARTITIONS" ] || [ "$LOGICAL_PARTITIONS" == "null" ]; then
    echo "Error: Could not find partition info for model '$MODEL' in $DEVICES_JSON or jq failed." >&2
    exit 1
fi

echo "Using dynamically fetched partitions for model: $MODEL"
echo "Boot Partitions: $BOOT_PARTITIONS"
echo "Logical Partitions: $LOGICAL_PARTITIONS"

EXTRACTOR_FILTER_ARGS=()
if [ "$SKIP_LOGICAL" = "true" ]; then
    LOGICAL_CSV=$(jq -r --arg model "$MODEL" '.devices[$model].logical_partitions | join(",")' "$DEVICES_JSON")
    EXTRACTOR_FILTER_ARGS=(-exclude_partitions "$LOGICAL_CSV")
    echo "SKIP_LOGICAL is enabled: skipping logical partition extraction and archiving ($LOGICAL_CSV)."
fi

BODY="[$TAG](${URLS[0]}) (full)"

if [ "$SKIP_LOGICAL" = "true" ]; then
    mkdir -p ota out boot
else
    mkdir -p ota out dyn boot
fi

if [ ${#URLS[@]} -gt 1 ]; then
    download_file "${URLS[1]}" "ota_next.zip" &
    DL_PID=$!
fi

echo "Extracting initial payload..."
INIT_HASH_ARGS=()
if [ ${#URLS[@]} -eq 1 ]; then
    INIT_HASH_ARGS=(-hash_out "$HASH_TMP")
fi
"$OTA_EXTRACTOR" -output_dir ota -payload ota.zip -threads "$CORES" "${EXTRACTOR_FILTER_ARGS[@]}" "${INIT_HASH_ARGS[@]}" || { echo "Error: Failed to extract initial payload"; exit 1; }
echo "Initial payload extracted."
rm -f ota.zip

for (( idx=1; idx<${#URLS[@]}; idx++ )); do
    url="${URLS[$idx]}"
    echo "Waiting for prefetched incremental OTA: $url"
    if ! wait "$DL_PID"; then
        echo "Error: Prefetch download failed for $url" >&2
        exit 1
    fi
    DL_PID=""
    mv ota_next.zip ota.zip

    read_ota_metadata "ota.zip"
    BODY="$BODY -> [$TAG]($url)"

    if [ $((idx + 1)) -lt ${#URLS[@]} ]; then
        download_file "${URLS[$((idx + 1))]}" "ota_next.zip" &
        DL_PID=$!
    fi

    mkdir -p ota_new
    STEP_HASH_ARGS=()
    if [ $((idx + 1)) -eq ${#URLS[@]} ]; then
        STEP_HASH_ARGS=(-hash_out "$HASH_TMP")
    fi
    "$OTA_EXTRACTOR" \
        -input_dir ota \
        -output_dir ota_new \
        -payload ota.zip \
        -threads "$CORES" \
        -prune_input \
        -skip_source_hash \
        -carry_unlisted \
        "${EXTRACTOR_FILTER_ARGS[@]}" \
        "${STEP_HASH_ARGS[@]}" || { echo "Error: Failed to extract incremental payload for $url"; exit 1; }
    rm -f ota.zip
    rm -rf ota
    mv ota_new ota
done

BODY=$(printf "%s\n\n**Fingerprint:**\n%s" "$BODY" "${FINGERPRINT//|/$'\n'}")

if [ "$SKIP_LOGICAL" = "true" ]; then
    BODY=$(printf "%s\n\n> **Note:** Boot and firmware partitions only. Logical partitions are omitted; extract them from the Full OTA package." "$BODY")
fi

if [ -n "${GITHUB_RUN_ID:-}" ]; then
    RUN_URL="${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}"
    BODY=$(printf "%s\n\n**Workflow Run**: [Here](%s)" "$BODY" "$RUN_URL")
fi

cd ota

HASH_FILE="../out/${TAG}-hash.sha256"

# Lines prefixed with '#' are ignored by sha256sum -c
generate_metadata_notice | sed 's/^/# /' > "$HASH_FILE"
echo "" >> "$HASH_FILE"

echo "--- SHA256 Hashes (verified during extraction) ---"
sort -k2 -V "$HASH_TMP" | tee -a "$HASH_FILE"
rm -f "$HASH_TMP"

echo "Organizing images..."

for f in $BOOT_PARTITIONS; do
    [ -f "${f}.img" ] && mv "${f}.img" ../boot
done

if [ "$SKIP_LOGICAL" != "true" ]; then
    for f in $LOGICAL_PARTITIONS; do
        [ -f "${f}.img" ] && mv "${f}.img" ../dyn
    done
fi

generate_metadata_notice > spike0en_nothing_archive.txt

[ -d "../boot" ] && cp spike0en_nothing_archive.txt ../boot/
if [ "$SKIP_LOGICAL" != "true" ]; then
    [ -d "../dyn" ] && cp spike0en_nothing_archive.txt ../dyn/
fi

echo "Archiving images using Rust streaming .tar.zst..."

if [ -d "../boot" ] && [ -n "$(ls -A ../boot 2>/dev/null)" ]; then
    "$OTA_EXTRACTOR" pack -input_dir ../boot -output "../out/${TAG}-image-boot.tar.zst" -level 6 -threads "$COMPRESSION_THREADS" -prune
fi

if [ -d "../ota" ] && [ -n "$(ls -A ../ota 2>/dev/null)" ]; then
    "$OTA_EXTRACTOR" pack -input_dir ../ota -output "../out/${TAG}-image-firmware.tar.zst" -level 6 -threads "$COMPRESSION_THREADS" -prune
fi

# 1950 MiB chunks stay under the 2 GiB GitHub Release asset limit
if [ "$SKIP_LOGICAL" != "true" ] && [ -d "../dyn" ] && [ -n "$(ls -A ../dyn 2>/dev/null)" ]; then
    LOGICAL_ZSTD_LEVEL=3
    if [ "$COMPRESSION_THREADS" -gt 8 ]; then
        LOGICAL_ZSTD_LEVEL=5
    fi
    "$OTA_EXTRACTOR" pack -input_dir ../dyn -output "../out/${TAG}-image-logical.tar.zst" -level "$LOGICAL_ZSTD_LEVEL" -threads "$COMPRESSION_THREADS" -window_log 25 -split_mib 1950 -prune
fi

echo "Setting GitHub Actions outputs..."

RELEASE_TAG_NAME="$TAG"
if [ -n "${INPUT_NAME:-}" ]; then
    echo "Using provided input name '$INPUT_NAME' as release tag name."
    RELEASE_TAG_NAME="$INPUT_NAME"
else
    echo "No input name provided, using extracted tag '$TAG' as release tag name."
fi

if [ -n "${GITHUB_OUTPUT:-}" ]; then
    {
        echo "release_tag=$RELEASE_TAG_NAME"
        echo "release_name=$TAG"
        echo "body<<EOF"
        echo "$BODY"
        echo "EOF"
    } >> "$GITHUB_OUTPUT"
fi

echo "Script completed successfully."

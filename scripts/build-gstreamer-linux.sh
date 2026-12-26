#!/bin/sh
set -eu

app_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
src="$app_root/native/gstreamer"
case $(uname -m) in
  x86_64) target=linux-x64 ;;
  aarch64) target=linux-arm64 ;;
  *) echo 'Unsupported GStreamer helper architecture.' >&2; exit 1 ;;
esac

packages='gstreamer-1.0 gstreamer-base-1.0 gstreamer-app-1.0 gstreamer-audio-1.0 alsa'
pkg-config --atleast-version=1.16 gstreamer-1.0
pkg-config --exists $packages
output="$src/bin/$target"
mkdir -p "$output"
temporary=$(mktemp "$output/.still-gstreamer.XXXXXXXX")
trap 'rm -f -- "$temporary"' EXIT
trap 'rm -f -- "$temporary"; exit 129' HUP
trap 'rm -f -- "$temporary"; exit 130' INT
trap 'rm -f -- "$temporary"; exit 143' TERM

${CC:-cc} -O2 -std=gnu11 -Wall -Wextra -Werror $(pkg-config --cflags $packages) \
  "$src/still-gstreamer.c" "$src/still-spectrum.c" "$src/gst-output.c" "$src/gst-media-source.c" \
  "$src/still-hifi-scan.c" "$src/still-pcm-filter.c" "$src/still-pcm-processing.c" "$src/still-dop-guard.c" "$src/still-ab-loop.c" \
  $(pkg-config --libs $packages) -lm -o "$temporary"
chmod 0755 "$temporary"
mv -f -- "$temporary" "$output/still-gstreamer"
printf '%s\n' "$output/still-gstreamer"

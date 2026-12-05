#!/usr/bin/env bash
# Renders the web copies of the heavy artwork (commercial polish P2, the weight pass): smaller files
# that look the same. The masters stay where they are and are never served; the copies go to
# design/cloche-ds/assets/web/, and the CSS and components point at the copies.
#
#   plates  the four header plates, AVIF and WebP at 1x (1920 wide) and 2x (2880 wide, or the
#           master's width when it is narrower). paper.css serves them through image-set().
#   stills  the four doorway stills, AVIF and WebP at 1376, 2064 and 2752 wide (half, three
#           quarters and the full 2752 of the master). ds/stills.ts serves them through srcset.
#   scene   the landing's table scene behind the hero, AVIF and WebP at 960 and 1536 wide (the
#           master's full width). pages/Landing.tsx serves it through <picture> and srcset.
#   fibre   the paper fibre scan as lossless WebP. Its alpha is opaque throughout, so it goes; the
#           run fails unless every pixel matches the PNG. paper.css --cl-paper-fibres.
#   fonts   the webfont as woff2 in design/fonts/web/, every axis kept. Nunito splits in two:
#           latin (with the combining marks, so a typed accent still sits on its letter)
#           and latin-ext, everything else it draws; the browser fetches latin-ext only for a
#           page that shows one of those letters, such as a participant's initial. The run fails if
#           a codepoint or an axis goes missing, or if a fonts.css lacks a latin-ext range.
#
# Tools: ImageMagick 7 built with AVIF (libheif) and WebP (libwebp); fontTools with brotli
# (pyftsubset, fonttools). Nothing here runs at build or run time; rerun it only when a master
# changes, and commit what it writes.
#
# Usage: scripts/render-web-assets.sh [plates|stills|scene|fibre|fonts|all]   (default: all)
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
assets="$root/design/cloche-ds/assets"
out="$assets/web"

# The plates sit at 40 to 62 per cent opacity under a lamp vignette and a fade, so they take a
# lower quality than the stills, which are shown whole in the doorway's torn window.
plate_avif_q=50
plate_webp_q=70
still_avif_q=60
still_webp_q=76

plates=(header--darkened-sill header--valet-tray header--drawn-drapery header--view-through-the-door)
stills=(inverted-cup turn-of-the-key coat-and-hat-stand valet-tray)
still_widths=(1376 2064 2752)
# The scene sits whole under the hero's words, so it takes the stills' quality.
scene_widths=(960 1536)

fonts="$root/design/fonts"
fonts_out="$fonts/web"
# Google Fonts' latin range, plus the combining diacritical marks (U+0300-036F).
latin='U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0300-036F,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD'

need_fonts() {
  if ! command -v pyftsubset >/dev/null || ! command -v fonttools >/dev/null \
    || ! python3 -c 'import fontTools, brotli' 2>/dev/null; then
    echo "render-web-assets: needs fontTools with brotli (pyftsubset, fonttools)" >&2; exit 1
  fi
}

need() {
  command -v magick >/dev/null || { echo "render-web-assets: needs ImageMagick 7 (magick)" >&2; exit 1; }
  local fmt
  for fmt in AVIF WEBP; do
    magick -list format | grep -q "^ *$fmt\*\? .* rw" \
      || { echo "render-web-assets: this ImageMagick cannot write $fmt" >&2; exit 1; }
  done
}

# encode SRC WIDTH DEST_STEM AVIF_Q WEBP_Q: one AVIF and one WebP, never wider than the master.
encode() {
  local src=$1 width=$2 stem=$3 avif_q=$4 webp_q=$5
  magick "$src" -resize "${width}x>" -strip -quality "$avif_q" -define heic:speed=4 "$stem.avif"
  magick "$src" -resize "${width}x>" -strip -quality "$webp_q" \
    -define webp:method=6 -define webp:use-sharp-yuv=true "$stem.webp"
}

render_plates() {
  local name
  for name in "${plates[@]}"; do
    encode "$assets/illustrations/headers/$name.jpg" 1920 "$out/$name@1x" "$plate_avif_q" "$plate_webp_q"
    encode "$assets/illustrations/headers/$name.jpg" 2880 "$out/$name@2x" "$plate_avif_q" "$plate_webp_q"
  done
}

render_stills() {
  local name width
  for name in "${stills[@]}"; do
    for width in "${still_widths[@]}"; do
      encode "$assets/illustrations/$name.jpg" "$width" "$out/$name-$width" "$still_avif_q" "$still_webp_q"
    done
  done
}

render_scene() {
  local width
  for width in "${scene_widths[@]}"; do
    encode "$assets/illustrations/landing--table-scene.jpg" "$width" "$out/landing--table-scene-$width" "$still_avif_q" "$still_webp_q"
  done
}

render_fibre() {
  local src="$assets/texture/paper-fibres.png" dest="$out/paper-fibres.webp" diff
  magick "$src" -alpha off -define webp:lossless=true -define webp:method=6 "$dest"
  diff=$(magick compare -metric AE "$src" "$dest" null: 2>&1 | cut -d' ' -f1) || true
  [[ $diff == 0 ]] || { echo "render-web-assets: fibre WebP differs from the PNG in $diff pixels" >&2; exit 1; }
}

render_fonts() {
  need_fonts
  mkdir -p "$fonts_out"
  split_face Nunito-Variable "$root/design/cloche-ds/tokens/fonts.css"
  python3 - "$fonts" <<'PY'
import sys
from fontTools.ttLib import TTFont
d = sys.argv[1]
def axes(f): return [(a.axisTag, a.minValue, a.defaultValue, a.maxValue) for a in f['fvar'].axes]
split = ['-latin', '-latin-ext']
for face, parts in [('Nunito-Variable', split)]:
    master = TTFont(f'{d}/{face}.ttf')
    webs = [TTFont(f'{d}/web/{face}{p}.woff2') for p in parts]
    lost = set(master.getBestCmap()) - set().union(*(set(w.getBestCmap()) for w in webs))
    if lost: sys.exit(f'render-web-assets: {face} lost {len(lost)} codepoints')
    if any(axes(w) != axes(master) for w in webs): sys.exit(f'render-web-assets: {face} lost an axis')
PY
  find "$fonts_out" -maxdepth 1 -type f -printf '%8s  %f\n' | sort -k2
}

# One face in two woff2 parts, latin and latin-ext (everything else it maps), then a check that each
# fonts.css named after the face declares the latin-ext part with exactly that unicode-range.
split_face() {
  local face=$1 ext part range css
  shift
  ext=$(python3 - "$fonts/$face.ttf" "$latin" <<'PY'
import sys
from fontTools.ttLib import TTFont
from fontTools.subset import parse_unicodes
rest = sorted(set(TTFont(sys.argv[1]).getBestCmap()) - set(parse_unicodes(sys.argv[2])))
runs = []
for cp in rest:
    if runs and cp == runs[-1][1] + 1: runs[-1][1] = cp
    else: runs.append([cp, cp])
print(','.join(f'U+{a:04X}' if a == b else f'U+{a:04X}-{b:04X}' for a, b in runs))
PY
)
  for part in latin latin-ext; do
    if [[ $part == latin ]]; then range=$latin; else range=$ext; fi
    pyftsubset "$fonts/$face.ttf" --unicodes="$range" --layout-features='*' \
      --name-IDs='*' --notdef-outline --flavor=woff2 \
      --output-file="$fonts_out/$face-$part.woff2"
  done
  for css in "$@"; do
    grep -qF "unicode-range: $ext;" "$css" \
      || { echo "render-web-assets: $css needs the $face latin-ext face with unicode-range: $ext;" >&2; exit 1; }
  done
}

main() {
  local what=${1:-all}
  need
  mkdir -p "$out"
  case $what in
    plates) render_plates ;;
    stills) render_stills ;;
    scene) render_scene ;;
    fibre) render_fibre ;;
    fonts) render_fonts; return ;;
    all) render_plates; render_stills; render_scene; render_fibre; render_fonts ;;
    *) echo "usage: $0 [plates|stills|scene|fibre|fonts|all]" >&2; exit 2 ;;
  esac
  find "$out" -maxdepth 1 -type f -printf '%8s  %f\n' | sort -k2
}

main "$@"

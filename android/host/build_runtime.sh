#!/usr/bin/env bash
# ===================================================================
#  android/host/build_runtime.sh — подготовка Android-хоста «Димаджинариума»
# ===================================================================
# Собирает всё, что кладётся в APK-сервер:
#   1. встроенный Node.js (Termux-сборка под arm64) + его .so → jniLibs
#      (libdimnode.so и библиотеки с исправленными SONAME/NEEDED);
#   2. исходники сервера dimadzhinarium (src/*.mjs, src/*.html, schema.sql)
#      → assets/server (раскладка как в репозитории; бандл не нужен —
#      сервер без внешних зависимостей).
#
# Банк LQUIZ в APK не входит (боты в хосте недоступны, играют люди).
#
# Запуск (из любой папки):  bash android/host/build_runtime.sh
# Требуется: patchelf, curl, dpkg-deb (node/esbuild не нужны).
# Кэш deb-пакетов: host/.cache (переопределяется DIM_RUNTIME_CACHE=...).
# ===================================================================
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ANDROID_DIR="$(cd "$HERE/.." && pwd)"
PROJECT_ROOT="$(cd "$ANDROID_DIR/.." && pwd)"
SRC="$PROJECT_ROOT/src"
SCHEMA="$PROJECT_ROOT/schema.sql"
CACHE="${DIM_RUNTIME_CACHE:-$HERE/.cache}"
ASSETS="$HERE/src/main/assets"
JNI="$HERE/src/main/jniLibs/arm64-v8a"
BASE_URL="https://packages-cf.termux.dev/apt/termux-main/pool/main"

command -v patchelf >/dev/null || { echo "❌ нужен patchelf (apt install patchelf)"; exit 1; }
command -v curl >/dev/null || { echo "❌ нужен curl"; exit 1; }
command -v dpkg-deb >/dev/null || { echo "❌ нужен dpkg-deb"; exit 1; }
[ -f "$SRC/server.mjs" ] || { echo "❌ не найден $SRC/server.mjs"; exit 1; }
[ -f "$SCHEMA" ] || { echo "❌ не найден $SCHEMA"; exit 1; }

mkdir -p "$CACHE" "$ASSETS/server/src" "$JNI"

# --- 1. Node.js + библиотеки из Termux -------------------------------
echo "== runtime: Node.js (Termux, arm64)"
DEBS=(
  "node.deb|$BASE_URL/n/nodejs-lts/nodejs-lts_24.24.0-1_aarch64.deb"
  "zlib.deb|$BASE_URL/z/zlib/zlib_1.4_aarch64.deb"
  "cares.deb|$BASE_URL/c/c-ares/c-ares_1.34.9_aarch64.deb"
  "libsqlite.deb|$BASE_URL/libs/libsqlite/libsqlite_3.55.0_aarch64.deb"
  "openssl.deb|$BASE_URL/o/openssl/openssl_1%3A4.1.1_aarch64.deb"
  "icu.deb|$BASE_URL/libi/libicu/libicu_79.1_aarch64.deb"
  "cxx.deb|$BASE_URL/libc/libc%2B%2B/libc%2B%2B_30_aarch64.deb"
)
for item in "${DEBS[@]}"; do
  name="${item%%|*}"; url="${item#*|}"
  if [ ! -f "$CACHE/$name" ]; then
    echo "  скачиваю $name"
    curl -fsSL -o "$CACHE/$name" "$url"
  fi
done

EXTRACT="$CACHE/extracted"
if [ ! -f "$EXTRACT/.done" ]; then
  rm -rf "$EXTRACT"; mkdir -p "$EXTRACT"
  for item in "${DEBS[@]}"; do
    name="${item%%|*}"
    dpkg-deb -x "$CACHE/$name" "$EXTRACT"
  done
  touch "$EXTRACT/.done"
fi
PREFIX="$EXTRACT/data/data/com.termux/files/usr"

rm -f "$JNI"/*.so
cp "$PREFIX/bin/node" "$JNI/libdimnode.so"
cp "$PREFIX/lib/libc++_shared.so" "$JNI/"
cp "$PREFIX/lib/libcares.so" "$JNI/"
cp "$PREFIX/lib/libsqlite3.so.3.55.0" "$JNI/libsqlite3.so"
cp "$PREFIX/lib/libz.so.1.4" "$JNI/libz.so"
cp "$PREFIX/lib/libcrypto.so.4" "$JNI/libcrypto.so"
cp "$PREFIX/lib/libssl.so.4" "$JNI/libssl.so"
cp "$PREFIX/lib/libicui18n.so.79.1" "$JNI/libicui18n.so"
cp "$PREFIX/lib/libicuuc.so.79.1" "$JNI/libicuuc.so"
cp "$PREFIX/lib/libicudata.so.79.1" "$JNI/libicudata.so"
chmod 644 "$JNI"/*.so

# Android упаковывает только lib*.so; версии в именах убираем и правим SONAME/NEEDED.
patchelf --replace-needed libz.so.1 libz.so \
         --replace-needed libcrypto.so.4 libcrypto.so \
         --replace-needed libssl.so.4 libssl.so \
         --replace-needed libicui18n.so.79 libicui18n.so \
         --replace-needed libicuuc.so.79 libicuuc.so \
         --remove-rpath "$JNI/libdimnode.so"
patchelf --set-soname libz.so --remove-rpath "$JNI/libz.so"
patchelf --set-soname libcrypto.so --remove-rpath "$JNI/libcrypto.so"
patchelf --set-soname libssl.so --replace-needed libcrypto.so.4 libcrypto.so --remove-rpath "$JNI/libssl.so"
patchelf --set-soname libicui18n.so --replace-needed libicuuc.so.79 libicuuc.so --remove-rpath "$JNI/libicui18n.so"
patchelf --set-soname libicuuc.so --replace-needed libicudata.so.79 libicudata.so --remove-rpath "$JNI/libicuuc.so"
patchelf --set-soname libicudata.so --remove-rpath "$JNI/libicudata.so"
patchelf --replace-needed libz.so.1 libz.so --remove-rpath "$JNI/libsqlite3.so"
patchelf --remove-rpath "$JNI/libc++_shared.so" "$JNI/libcares.so" 2>/dev/null || true
echo "  jniLibs: $(du -sh "$JNI" | cut -f1)"

# --- 2. Исходники сервера --------------------------------------------
echo "== assets: сервер"
rm -rf "$ASSETS/server"
mkdir -p "$ASSETS/server/src"
cp "$SRC"/*.mjs "$SRC"/*.html "$ASSETS/server/src/"
cp "$SCHEMA" "$ASSETS/server/schema.sql"
# запас вопросов BINGO_TG (src/stock.mjs читает ../data/questions_BINGO_TG.json)
mkdir -p "$ASSETS/server/data"
cp "$PROJECT_ROOT/data/questions_BINGO_TG.json" "$ASSETS/server/data/questions_BINGO_TG.json"
# сервер читает schema.sql как ../schema.sql от src/db.mjs — раскладка выше это повторяет
test -f "$ASSETS/server/src/server.mjs"
test -f "$ASSETS/server/schema.sql"
test -f "$ASSETS/server/data/questions_BINGO_TG.json"
echo "  файлов: $(find "$ASSETS/server" -type f | wc -l), $(du -sh "$ASSETS/server" | cut -f1)"

echo "✅ runtime готов:"
echo "   assets/server: $(du -sh "$ASSETS/server" | cut -f1)  (src/: $(ls "$ASSETS/server/src" | wc -l) файл(ов) + schema.sql)"
echo "   jniLibs: $(du -sh "$JNI" | cut -f1)"

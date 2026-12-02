#!/bin/bash
# 体验包（macOS arm64）一条命令重打：给定一个提交，叠上本分支的体验包改动，出一个能和正式版并存的 .app / zip / dmg。
#
# 只在 trial/*-pack 分支上，不进 main。用法：
#   scripts/pack-trial-mac.sh [提交，默认 origin/trial/1203]
# 环境变量（都可不设）：
#   PACK_BRANCH   体验包改动所在分支（默认 trial/1203-pack；脚本从它上面挑 subject 以 "chore(trial-pack)" 开头的提交）
#   BUILD_DIR     构建用的独立 worktree（默认 ~/Documents/repo/orbita-trial-pack-build；脚本会 checkout --detach，别在里面改东西）
#   OUT_DIR       产物目录（默认 本脚本所在 worktree 的 dist/）
#   SIGN_DIR      本机自签名证书目录（默认 ~/.config/orbita-local-signing，见下方「签名」）
#   ELECTRON_MIRROR / ELECTRON_BUILDER_BINARIES_MIRROR  连不上 GitHub 时用镜像（README「打包」）
#
# 和正式版并存靠这几处（理由写在 src/main/data-dirs.ts 的 trialDataDirs 与本分支的提交说明里）：
#   - 数据目录：代码里写死打包版用 ~/Library/Application Support/orbita-trial（productName 不改，钥匙串条目同名）；
#   - Bundle：CFBundleIdentifier = com.orbita.desktop.trial，显示名「orbita 体验版」，图标右下角加「体验」角标，.app 改名；
#   - 签名：用正式版同一张本机自签名证书，**签名标识仍是 com.orbita.desktop**——钥匙串里「orbita Safe Storage」
#     的访问控制按「identifier "com.orbita.desktop" and certificate root = 这张证书」放行，于是体验包读得出
#     副本里的 secrets.json，不弹钥匙串密码框；证书不在时退回 ad-hoc，第一次读密钥会弹一次框。
set -euo pipefail

COMMIT_ARG="${1:-origin/trial/1203}"
SELF_DIR="$(cd "$(dirname "$0")/.." && pwd)"
PACK_BRANCH="${PACK_BRANCH:-trial/1203-pack}"
BUILD_DIR="${BUILD_DIR:-$HOME/Documents/repo/orbita-trial-pack-build}"
OUT_DIR="${OUT_DIR:-$SELF_DIR/dist}"
SIGN_DIR="${SIGN_DIR:-$HOME/.config/orbita-local-signing}"
APP_NAME="orbita 体验版"
BUNDLE_ID="com.orbita.desktop.trial"
SIGN_IDENTIFIER="com.orbita.desktop"
export PATH="$BUILD_DIR/node_modules/.bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

say() { printf '\n[pack-trial] %s\n' "$*"; }
die() { printf '\n[pack-trial] 失败：%s\n' "$*" >&2; exit 1; }

[ "$(uname -s)" = "Darwin" ] && [ "$(uname -m)" = "arm64" ] || die "只支持 Apple Silicon 的 macOS"
command -v bun >/dev/null || die "找不到 bun"
command -v node >/dev/null || die "找不到 node"

cd "$SELF_DIR"
say "取远端：git fetch origin"
git fetch origin --quiet
COMMIT="$(git rev-parse --verify "$COMMIT_ARG^{commit}")" || die "解析不了提交 $COMMIT_ARG"
SHORT="$(git rev-parse --short=9 "$COMMIT")"
git rev-parse --verify "$PACK_BRANCH^{commit}" >/dev/null || die "没有分支 $PACK_BRANCH"
# 体验包改动 = PACK_BRANCH 上、不在目标提交里、subject 以 chore(trial-pack) 开头的提交（按时间正序）
PACK_COMMITS=()
while IFS= read -r line; do [ -n "$line" ] && PACK_COMMITS+=("$line"); done < <(
  git log --reverse --format='%H %s' "$COMMIT..$PACK_BRANCH" | awk '$2 ~ /^chore\(trial-pack\)/ {print $1}'
)
[ "${#PACK_COMMITS[@]}" -gt 0 ] || die "$PACK_BRANCH 上没找到 chore(trial-pack) 提交"
say "目标提交 $SHORT，叠上 ${#PACK_COMMITS[@]} 个体验包提交：$(printf '%s ' "${PACK_COMMITS[@]}" | cut -c1-200)"

# ---------- 构建 worktree ----------
if [ ! -d "$BUILD_DIR/.git" ] && [ ! -f "$BUILD_DIR/.git" ]; then
  say "新建构建 worktree：$BUILD_DIR"
  git worktree add --detach "$BUILD_DIR" "$COMMIT"
fi
cd "$BUILD_DIR"
git cherry-pick --abort >/dev/null 2>&1 || true
git reset --hard --quiet
git clean -fdq -e node_modules -e build/bin
git checkout --detach --quiet "$COMMIT"
for c in "${PACK_COMMITS[@]}"; do
  git -c user.name="pack-trial" -c user.email="pack-trial@localhost" cherry-pick --allow-empty --keep-redundant-commits "$c" >/dev/null \
    || { git cherry-pick --abort || true; die "体验包提交 $c 叠不上 $SHORT（冲突）。先在 $PACK_BRANCH 上把它 rebase 到新提交再重打"; }
done
BUILT_HEAD="$(git rev-parse --short=9 HEAD)"
VERSION="$(node -p 'require("./package.json").version')"

say "依赖：bun install --frozen-lockfile"
bun install --frozen-lockfile
[ -f node_modules/electron/path.txt ] || node node_modules/electron/install.js
node -e "require('electron')" >/dev/null || die "electron 没装好"

say "随包二进制：rg / fd / officecli / llama-server"
node scripts/fetch-search-bins.mjs darwin arm64
node scripts/fetch-officecli.mjs darwin arm64
node scripts/fetch-llama.mjs darwin arm64

say "编译：electron-vite build"
electron-vite build

# ---------- 图标：原图右下角加「体验」角标 ----------
ICON_ARGS=()
TRIAL_ICON="$BUILD_DIR/build/icon-trial.icns"
if python3 - "$BUILD_DIR/build/icon.png" "$TRIAL_ICON" <<'PY'
import os, subprocess, sys, tempfile
from PIL import Image, ImageDraw, ImageFont
src, dst = sys.argv[1], sys.argv[2]
base = Image.open(src).convert("RGBA").resize((1024, 1024), Image.LANCZOS)
draw = ImageDraw.Draw(base)
# 右下角一枚橙色圆角签：与正式版一眼分开（Dock、访达、Spotlight 都看得到）
box = (560, 760, 1000, 990)
draw.rounded_rectangle(box, radius=70, fill=(232, 106, 26, 255), outline=(255, 255, 255, 255), width=14)
font = None
for path in ("/System/Library/Fonts/PingFang.ttc", "/System/Library/Fonts/STHeiti Medium.ttc", "/System/Library/Fonts/Hiragino Sans GB.ttc"):
    try:
        font = ImageFont.truetype(path, 150)
        break
    except OSError:
        continue
if font is None:
    sys.exit(1)
text = "体验"
l, t, r, b = draw.textbbox((0, 0), text, font=font)
cx, cy = (box[0] + box[2]) / 2, (box[1] + box[3]) / 2
draw.text((cx - (r - l) / 2 - l, cy - (b - t) / 2 - t), text, font=font, fill=(255, 255, 255, 255))
work = tempfile.mkdtemp()
iconset = os.path.join(work, "trial.iconset")
os.mkdir(iconset)
for size in (16, 32, 128, 256, 512):
    base.resize((size, size), Image.LANCZOS).save(os.path.join(iconset, f"icon_{size}x{size}.png"))
    base.resize((size * 2, size * 2), Image.LANCZOS).save(os.path.join(iconset, f"icon_{size}x{size}@2x.png"))
subprocess.run(["iconutil", "-c", "icns", iconset, "-o", dst], check=True)
PY
then
  ICON_ARGS=(-c.mac.icon="$TRIAL_ICON")
  say "图标：已生成带「体验」角标的 $TRIAL_ICON"
else
  say "图标：没生成成（缺 Pillow 或字体），沿用原图标——显示名与主题仍能区分"
fi

# ---------- electron-builder：只出 .app（签名与压包在后面自己做） ----------
say "打包：electron-builder --mac dir --arm64（appId=$BUNDLE_ID）"
rm -rf dist-trial
electron-builder --mac dir --arm64 --publish never \
  -c.directories.output=dist-trial \
  -c.appId="$BUNDLE_ID" \
  -c.mac.extendInfo.CFBundleDisplayName="$APP_NAME" \
  -c.mac.extendInfo.NSMicrophoneUsageDescription="orbita uses the microphone for voice input: what you say is transcribed into the message box." \
  "${ICON_ARGS[@]}"
SRC_APP="dist-trial/mac-arm64/orbita.app"
[ -d "$SRC_APP" ] || die "没找到 $SRC_APP"
APP="dist-trial/mac-arm64/$APP_NAME.app"
mv "$SRC_APP" "$APP"

# ---------- 签名 ----------
CERT="$SIGN_DIR/cert.pem"
KC="$HOME/Library/Keychains/orbita-local-signing.keychain-db"
if [ -f "$CERT" ] && [ -f "$KC" ] && [ -f "$SIGN_DIR/keychain-password" ]; then
  HASH="$(openssl x509 -in "$CERT" -noout -fingerprint -sha1 | sed 's/.*=//; s/://g')"
  security unlock-keychain -p "$(cat "$SIGN_DIR/keychain-password")" "$KC"
  SIGN=(codesign --force --keychain "$KC" --sign "$HASH")
  say "签名：本机自签名证书 $HASH，主程序签名标识 $SIGN_IDENTIFIER"
else
  SIGN=(codesign --force --sign -)
  say "签名：没找到 $SIGN_DIR 的证书，退回 ad-hoc——第一次读服务商密钥时钥匙串会弹框"
fi
# 由内到外：原生模块与 dylib → 框架与 helper → 主应用（保留 electron-builder 写好的 entitlements）
find "$APP/Contents" -type f \( -name "*.node" -o -name "*.dylib" \) -print0 | while IFS= read -r -d '' f; do
  if file "$f" | grep -q "Mach-O"; then "${SIGN[@]}" "$f" >/dev/null 2>&1 || true; fi
done
for f in "$APP"/Contents/Resources/bin/rg "$APP"/Contents/Resources/bin/fd "$APP"/Contents/Resources/bin/officecli/officecli "$APP"/Contents/Resources/bin/llama/llama-server; do
  [ -f "$f" ] && "${SIGN[@]}" "$f" >/dev/null 2>&1 || true
done
for f in "$APP"/Contents/Frameworks/*.framework "$APP"/Contents/Frameworks/*.app; do
  "${SIGN[@]}" --preserve-metadata=entitlements "$f"
done
"${SIGN[@]}" --preserve-metadata=entitlements --identifier "$SIGN_IDENTIFIER" "$APP"
codesign --verify --deep --strict "$APP" || die "签名校验没过"
codesign -d -r- "$APP" 2>&1 | tail -1

# ---------- 压包 ----------
mkdir -p "$OUT_DIR"
BASE="orbita-$VERSION-trial-1203-$SHORT-arm64"
STAGE="$(mktemp -d)"
ditto "$APP" "$STAGE/$APP_NAME.app"
say "zip：$OUT_DIR/$BASE.zip"
rm -f "$OUT_DIR/$BASE.zip" "$OUT_DIR/$BASE.dmg"
(cd "$STAGE" && ditto -c -k --sequesterRsrc --keepParent "$APP_NAME.app" "$OUT_DIR/$BASE.zip")
say "dmg：$OUT_DIR/$BASE.dmg"
# 不放 /Applications 快捷方式：体验包不装进 /Applications，拖到 ~/Applications 或任意目录即可
hdiutil create -volname "orbita 体验版" -srcfolder "$STAGE" -ov -format UDZO "$OUT_DIR/$BASE.dmg" >/dev/null
hdiutil verify "$OUT_DIR/$BASE.dmg" >/dev/null || die "dmg 校验没过"
rm -rf "$STAGE"
# 解开的 .app 也留一份，主会话 / 用户可以直接双击
rm -rf "$OUT_DIR/$BASE"
mkdir -p "$OUT_DIR/$BASE"
ditto "$APP" "$OUT_DIR/$BASE/$APP_NAME.app"

{
  echo "目标提交: $(git rev-parse "$COMMIT") ($COMMIT_ARG)"
  echo "构建 HEAD: $BUILT_HEAD（目标提交 + 体验包提交）"
  for c in "${PACK_COMMITS[@]}"; do echo "体验包提交: $(git -C "$SELF_DIR" log -1 --format='%h %s' "$c")"; done
  echo "版本: $VERSION"
  echo "构建时间: $(date '+%Y-%m-%d %H:%M:%S %z')"
  echo "签名: $(codesign -dvv "$APP" 2>&1 | grep -E '^(Identifier|Authority)=' | tr '\n' ' ')"
  shasum -a 256 "$OUT_DIR/$BASE.zip" "$OUT_DIR/$BASE.dmg"
} > "$OUT_DIR/$BASE.txt"
cat "$OUT_DIR/$BASE.txt"
say "完成：$OUT_DIR/$BASE.{dmg,zip,txt} 与 $OUT_DIR/$BASE/$APP_NAME.app"

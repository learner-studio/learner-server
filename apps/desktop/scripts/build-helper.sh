#!/usr/bin/env bash
# Builds the helper the one Learner app runs on macOS (README.md, "The helper protocol"):
#   scripts/build-helper.sh <out-dir>   ->  <out-dir>/LearnerNative.app
# The app's own bundle carries it at Contents/Helpers/LearnerNative.app. Signed ad hoc;
# whoever signs the app signs this again with the same identity.
set -euo pipefail

[ $# -eq 1 ] || { echo "usage: $0 <out-dir>" >&2; exit 2; }
PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$1"
BUNDLE="$(cd "$1" && pwd)/LearnerNative.app"

"${PROJECT_DIR}/scripts/fetch-voice-id.sh"
(cd "${PROJECT_DIR}" && swift build -c release --product LearnerDesktop)

rm -rf "${BUNDLE}"
mkdir -p "${BUNDLE}/Contents/MacOS" "${BUNDLE}/Contents/Resources"
cp "${PROJECT_DIR}/.build/release/LearnerDesktop" "${BUNDLE}/Contents/MacOS/learner-native"
cp -R "${PROJECT_DIR}/menu-bar-app/Models/silero-vad.mlmodelc" "${BUNDLE}/Contents/Resources/"
cp "${PROJECT_DIR}/menu-bar-app/Models/3dspeaker_speech_campplus_sv_en_voxceleb_16k.onnx" "${BUNDLE}/Contents/Resources/"
cp "${PROJECT_DIR}/third_party/sherpa-onnx/NOTICE" "${BUNDLE}/Contents/Resources/sherpa-onnx-NOTICE.txt"
cp "${PROJECT_DIR}/third_party/sherpa-onnx/LICENSE" "${BUNDLE}/Contents/Resources/sherpa-onnx-LICENSE.txt"

# The bundle id is the menu-bar app's: the coach's settings (UserDefaults) are kept under it.
cat > "${BUNDLE}/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleExecutable</key>
    <string>learner-native</string>
    <key>CFBundleIdentifier</key>
    <string>com.benpollack.ai-aggregator-menubar</string>
    <key>CFBundleName</key>
    <string>Learner</string>
    <key>CFBundlePackageType</key>
    <string>APPL</string>
    <key>CFBundleShortVersionString</key>
    <string>1.0.0</string>
    <key>LSMinimumSystemVersion</key>
    <string>15.0</string>
    <key>LSUIElement</key>
    <true/>
    <key>NSHighResolutionCapable</key>
    <true/>
    <key>NSMicrophoneUsageDescription</key>
    <string>Learner listens for your own speech on the microphone, on this Mac only (no audio is stored or sent), to time how long you have been talking and, with Voice ID on, to tell your voice from others'.</string>
    <key>NSSpeechRecognitionUsageDescription</key>
    <string>When you enroll your voice for Voice ID, Learner follows your reading of the enrollment passage so each word turns green as you say it. Recognition runs on this Mac only; nothing is sent or stored.</string>
    <key>NSBluetoothAlwaysUsageDescription</key>
    <string>Learner connects directly to your Pavlok wristband over Bluetooth Low Energy for speech coaching feedback.</string>
</dict>
</plist>
PLIST
plutil -lint -s "${BUNDLE}/Contents/Info.plist"
codesign --force --sign - "${BUNDLE}"
codesign --verify --strict "${BUNDLE}"
echo "Built ${BUNDLE}"

#!/usr/bin/env bash
set -euo pipefail

apk="${1:?usage: emulator-smoke.sh <apk>}"
sdk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-/usr/local/lib/android/sdk}}"
sdkmanager="$sdk/cmdline-tools/latest/bin/sdkmanager"
avdmanager="$sdk/cmdline-tools/latest/bin/avdmanager"
emulator="$sdk/emulator/emulator"
adb="$sdk/platform-tools/adb"

yes | "$sdkmanager" --licenses >/dev/null 2>&1 || true
"$sdkmanager" "platform-tools" "emulator" "system-images;android-34;google_apis;x86_64" >/dev/null
echo no | "$avdmanager" create avd -n chisabot-smoke -k "system-images;android-34;google_apis;x86_64" --force >/dev/null

"$emulator" -avd chisabot-smoke -no-window -no-audio -no-boot-anim -gpu swiftshader_indirect -no-snapshot > "$RUNNER_TEMP/emulator.log" 2>&1 &
emu_pid=$!
trap 'kill "$emu_pid" 2>/dev/null || true' EXIT

"$adb" wait-for-device
booted=0
for _ in $(seq 1 120); do
  if [ "$("$adb" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = "1" ]; then
    booted=1
    break
  fi
  sleep 2
done
if [ "$booted" != "1" ]; then
  cat "$RUNNER_TEMP/emulator.log" >&2 || true
  exit 1
fi

"$adb" install -r "$apk"
"$adb" shell am start -W -n cn.ayase.chisabot/.MainActivity
sleep 5
"$adb" shell pidof cn.ayase.chisabot >/dev/null
if "$adb" logcat -d -b crash | grep -q "cn.ayase.chisabot"; then
  "$adb" logcat -d -b crash >&2
  exit 1
fi
"$adb" uninstall cn.ayase.chisabot >/dev/null || true
echo "Android emulator smoke ok"

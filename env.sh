# Mòpyon Android build environment
# Usage: source ~/workspace/mopyon-android/env.sh
export JAVA_HOME="$HOME/.local/jdk-21"
export ANDROID_HOME="$HOME/.android/sdk"
export ANDROID_SDK_ROOT="$ANDROID_HOME"
export PATH="$JAVA_HOME/bin:$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/platform-tools:$PATH"

# The JVM runs as root with user.home=/root while the shell's HOME is
# /home/hatch, so Gradle would otherwise use /root/.gradle. Pin it here.
export GRADLE_USER_HOME="$HOME/.gradle"

# The VM reaches the internet through an egress proxy (env vars https_proxy etc.).
# Java tools (sdkmanager, Gradle) don't read those vars, so translate them into
# JVM proxy flags at source time. The proxy credentials come from the live
# environment, never hardcoded here.
if [ -n "${https_proxy:-}" ]; then
  _proxy="${https_proxy#*://}"
  _userpass="${_proxy%%@*}"
  _hostport="${_proxy##*@}"
  export JDK_JAVA_OPTIONS="-Dhttps.proxyHost=${_hostport%%:*} -Dhttps.proxyPort=${_hostport##*:} -Dhttps.proxyUser=${_userpass%%:*} -Dhttps.proxyPassword=${_userpass#*:} -Dhttp.proxyHost=${_hostport%%:*} -Dhttp.proxyPort=${_hostport##*:} -Dhttp.proxyUser=${_userpass%%:*} -Dhttp.proxyPassword=${_userpass#*:} -Dhttps.nonProxyHosts=localhost|127.0.0.1 -Dhttp.nonProxyHosts=localhost|127.0.0.1 -Djdk.http.auth.tunneling.disabledSchemes= -Djdk.http.auth.proxying.disabledSchemes="
  unset _proxy _userpass _hostport
fi

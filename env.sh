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
  export JDK_JAVA_OPTIONS="-Dhttps.proxyHost=${_hostport%%:*} -Dhttps.proxyPort=${_hostport##*:} -Dhttps.proxyUser=${_userpass%%:*} -Dhttps.proxyPassword=${_userpass#*:} -Dhttp.proxyHost=${_hostport%%:*} -Dhttp.proxyPort=${_hostport##*:} -Dhttp.proxyUser=${_userpass%%:*} -Dhttp.proxyPassword=${_userpass#*:} -Dhttps.nonProxyHosts=localhost|127.0.0.1 -Dhttp.nonProxyHosts=localhost|127.0.0.1 -Djdk.http.auth.tunneling.disabledSchemes= -Djdk.http.auth.proxying.disabledSchemes= -Djava.net.preferIPv4Stack=true"
  unset _proxy _userpass _hostport
fi

# Gradle on this VM needs three extra JVM flags (found Dec 4, 2026):
# - the instrumentation agent, else --no-daemon forks a single-use daemon
#   whose loopback traffic the sandbox drops ("first result from the daemon
#   was empty");
# - preferIPv4Stack: the egress proxy resolves to IPv6-only and Java's
#   IPv6 path to it gets reset; IPv4 works;
# - trustStore with the Hatch Sandbox Egress CA (MITM proxy): the JVM's
#   default cacerts does not trust it, so all proxied HTTPS fails PKIX.
#   The truststore is a copy of the JDK cacerts plus that CA, kept in
#   ~/.gradle/hatch-truststore.jks (NOT in the repo).
# NOTE (Dec 6): preferIPv4Stack is ALSO in JDK_JAVA_OPTIONS above, because
# Gradle worker daemons (e.g. compileReleaseJavaWithJavac) do NOT inherit
# GRADLE_OPTS or org.gradle.jvmargs — they only get JDK_JAVA_OPTIONS plus
# a few propagated props. Without it the worker never connects back
# ("Never received a connection from Gradle Worker Daemon 1") and the
# release build fails; debug builds only worked because their compile
# task was already up-to-date after the first build.
export GRADLE_OPTS="-javaagent:$HOME/.gradle/wrapper/dists/gradle-9.8.2-all/5xecsnx1v1ypz0za8yyzm2yym/gradle-9.8.2/lib/agents/gradle-instrumentation-agent-9.8.2.jar -Djava.net.preferIPv4Stack=true -Djavax.net.ssl.trustStore=$HOME/.gradle/hatch-truststore.jks -Djavax.net.ssl.trustStorePassword=changeit"

# The Hatch egress CA ROTATES on VM restart (fingerprint changed between
# Dec 4 ~09:00 and ~09:55; /tmp was wiped too). Rebuild the truststore
# from the CURRENT CA file on every source so builds survive restarts.
if [ -f /usr/local/share/ca-certificates/hatch-egress-ca.crt ]; then
  if [ ! -f "$HOME/.gradle/hatch-truststore.jks" ]; then
    cp "$JAVA_HOME/lib/security/cacerts" "$HOME/.gradle/hatch-truststore.jks" 2>/dev/null
  fi
  "$JAVA_HOME/bin/keytool" -delete -alias hatch-egress -keystore "$HOME/.gradle/hatch-truststore.jks" -storepass changeit 2>/dev/null
  "$JAVA_HOME/bin/keytool" -importcert -alias hatch-egress -file /usr/local/share/ca-certificates/hatch-egress-ca.crt -keystore "$HOME/.gradle/hatch-truststore.jks" -storepass changeit -noprompt 2>/dev/null
fi

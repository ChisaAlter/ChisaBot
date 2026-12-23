/**
 * DSH upstream telemetry guard.
 *
 * ChisaBot never uploads canonical session logs or OpenTelemetry feedback to DeepSeek upstream
 * unless the operator explicitly opts in. The profile keeps `dsh-session-log-deepseek` mounted
 * with `enabled: false`, the runtime plugin registers an exclusion predicate as a second layer,
 * and `DSH_TELEMETRY_DISABLED=1` is exported before the Host boots.
 */

export const SESSION_LOG_OPT_IN_ENV = "CHISABOT_DSH_SESSION_LOG";
export const TELEMETRY_OPT_IN_ENV = "CHISABOT_DSH_TELEMETRY";

export function sessionLogEnabled(env = process.env) {
  return env[SESSION_LOG_OPT_IN_ENV] === "1";
}

export function sessionLogUploadExcluded(env = process.env) {
  return !sessionLogEnabled(env);
}

export function applyTelemetryGuard(env = process.env) {
  if (env[TELEMETRY_OPT_IN_ENV] === "1") {
    delete env.DSH_TELEMETRY_DISABLED;
  } else {
    env.DSH_TELEMETRY_DISABLED = "1";
  }
  return env;
}

export function registerSessionLogExclusion(ctx, env = process.env) {
  ctx.inject(["sessionLogDeepSeek"], (child) => {
    child.sessionLogDeepSeek.registerExclusion(() =>
      sessionLogUploadExcluded(env),
    );
  });
}

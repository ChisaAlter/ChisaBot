// Median-of-runs summary used by jank.mjs and compare.mjs.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const median = (xs) => {
  const v = xs
    .filter((x) => typeof x === "number" && Number.isFinite(x))
    .sort((a, b) => a - b);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : +((v[m - 1] + v[m]) / 2).toFixed(1);
};
const max = (xs) => {
  const v = xs.filter((x) => typeof x === "number");
  return v.length ? Math.max(...v) : null;
};

/** Phase-level numbers for one run (interactions collapsed to worst/sum). */
export function phaseMetrics(p) {
  const it = p.interactions || [];
  return {
    fps: p.fps,
    p95: p.p95,
    longTasks: p.longTasks,
    longTaskMs: p.longTaskMs,
    maxLongTask: p.maxLongTask,
    styleMs: p.styleMs,
    layoutMs: p.layoutMs,
    scriptMs: p.scriptMs,
    taskMs: p.taskMs,
    nodes: p.nodes,
    inpMax: max(it.map((x) => x.inp)),
    firstFrameMax: max(it.map((x) => x.firstFrameAfterChange)),
    droppedMax: max(it.map((x) => x.dropped1s)),
    forcedMs: p.trace?.forcedMs ?? null,
  };
}

export const SCENARIO_PHASES = {
  idle: ["idle"],
  sidebar: ["sidebar"],
  panel: ["panel"],
  switch: ["switch"],
  scroll: ["scroll"],
  stream: ["stream"],
  settings: ["settings-open-cold", "settings-pages", "settings-open-warm"],
  resize: ["resize"],
  orb: ["orb"],
};

const PHASE_REQUIRED_NUMERIC_FIELDS = [
  "fps",
  "p95",
  "longTasks",
  "longTaskMs",
  "maxLongTask",
  "styleMs",
  "layoutMs",
  "scriptMs",
  "taskMs",
  "nodes",
];
const SUMMARY_OPTIONAL_NUMERIC_FIELDS = [
  "inpMax",
  "firstFrameMax",
  "droppedMax",
  "forcedMs",
];
const KNOWN_PHASES = new Set(Object.values(SCENARIO_PHASES).flat());

function isFiniteNonNeg(val) {
  return typeof val === "number" && Number.isFinite(val) && val >= 0;
}

const INTERACTION_NUMERIC_FIELDS = [
  "inp",
  "inputDelay",
  "processing",
  "presentation",
  "firstFrameAfterChange",
  "domSettled",
  "fps1s",
  "dropped1s",
];

function isValidInteraction(item) {
  if (
    !item ||
    typeof item !== "object" ||
    Array.isArray(item) ||
    typeof item.label !== "string" ||
    item.label.length === 0
  ) {
    return false;
  }
  for (const field of INTERACTION_NUMERIC_FIELDS) {
    const val = item[field];
    if (val !== undefined && val !== null && !isFiniteNonNeg(val)) {
      return false;
    }
  }
  return true;
}

function isValidStreamCheck(sc) {
  if (!sc || typeof sc !== "object" || Array.isArray(sc)) return false;
  if (sc.valid !== true) return false;
  if (!Number.isInteger(sc.assistantAdded) || sc.assistantAdded < 1)
    return false;
  if (!Number.isInteger(sc.newErrorCards) || sc.newErrorCards !== 0)
    return false;
  if (sc.stillStreaming !== false) return false;
  if (!Number.isInteger(sc.chunksSent) || sc.chunksSent < 10) return false;
  if (sc.hasCompletionMarker !== true) return false;
  if (
    !Array.isArray(sc.observedLengths) ||
    sc.observedLengths.length < 2 ||
    !sc.observedLengths.every(isFiniteNonNeg)
  ) {
    return false;
  }
  const positiveObserved = sc.observedLengths.filter((len) => len > 0);
  if (
    positiveObserved.length < 2 ||
    new Set(positiveObserved).size < 2 ||
    !positiveObserved.every(
      (len, idx) => idx === 0 || len >= positiveObserved[idx - 1],
    )
  ) {
    return false;
  }
  if (
    sc.expectedMinAssistantTextLen !== undefined &&
    (!isFiniteNonNeg(sc.expectedMinAssistantTextLen) ||
      sc.expectedMinAssistantTextLen < 50)
  ) {
    return false;
  }
  const minRequiredLen = Math.max(500, sc.expectedMinAssistantTextLen ?? 500);
  if (!isFiniteNonNeg(sc.lastAssistantTextLen) || sc.lastAssistantTextLen < minRequiredLen) {
    return false;
  }
  if (
    sc.matchedAssistantTextLen !== undefined &&
    (!isFiniteNonNeg(sc.matchedAssistantTextLen) ||
      sc.matchedAssistantTextLen < minRequiredLen)
  ) {
    return false;
  }
  if (
    sc.addedMessages !== undefined &&
    (!Number.isInteger(sc.addedMessages) || sc.addedMessages < sc.assistantAdded)
  ) {
    return false;
  }
  if (
    sc.matchedSubmission !== true ||
    sc.incrementalOutput !== true ||
    sc.completionEvent !== true
  ) {
    return false;
  }
  return true;
}

function isValidPhase(phase, phaseName) {
  if (!phase || typeof phase !== "object" || Array.isArray(phase)) return false;
  for (const field of PHASE_REQUIRED_NUMERIC_FIELDS) {
    if (!isFiniteNonNeg(phase[field])) return false;
  }
  if (phase.trace !== undefined && phase.trace !== null) {
    if (typeof phase.trace !== "object" || Array.isArray(phase.trace)) {
      return false;
    }
    if (
      phase.trace.forcedMs !== undefined &&
      phase.trace.forcedMs !== null &&
      !isFiniteNonNeg(phase.trace.forcedMs)
    ) {
      return false;
    }
  }
  if (
    !Array.isArray(phase.interactions) ||
    !phase.interactions.every(isValidInteraction)
  ) {
    return false;
  }
  if (phaseName === "stream" || phase.streamCheck !== undefined) {
    if (!isValidStreamCheck(phase.streamCheck)) return false;
  }
  if (phaseName === "stream") {
    if (
      phase.interactions.length === 0 ||
      !phase.interactions.some((item) => item.label === "send")
    ) {
      return false;
    }
  }
  return true;
}

export function hasRequiredScenarioPhases(scenarios, phases) {
  if (!phases || typeof phases !== "object" || Array.isArray(phases))
    return false;
  if (!Array.isArray(scenarios) || scenarios.length === 0) return false;
  const seen = new Set();
  for (const scenario of scenarios) {
    if (
      typeof scenario !== "string" ||
      !Object.hasOwn(SCENARIO_PHASES, scenario) ||
      seen.has(scenario)
    )
      return false;
    seen.add(scenario);
    const requiredPhases = SCENARIO_PHASES[scenario];
    for (const phaseName of requiredPhases) {
      if (!Object.hasOwn(phases, phaseName)) return false;
      const phase = phases[phaseName];
      if (!isValidPhase(phase, phaseName)) return false;
    }
  }
  return true;
}

export function isValidRun(r) {
  if (!r || typeof r !== "object" || Array.isArray(r)) return false;
  if (r.valid !== undefined && r.valid !== true) return false;
  if (
    r.pageErrors !== undefined &&
    (!Number.isInteger(r.pageErrors) || r.pageErrors !== 0)
  ) {
    return false;
  }
  if (
    r.cleanupErrors !== undefined &&
    (!Array.isArray(r.cleanupErrors) || r.cleanupErrors.length > 0)
  ) {
    return false;
  }
  if (r.error !== undefined && r.error !== null && r.error !== "") {
    return false;
  }
  if (
    r.leftoverProfile !== undefined &&
    r.leftoverProfile !== null &&
    r.leftoverProfile !== ""
  ) {
    return false;
  }
  if (!r.phases || typeof r.phases !== "object" || Array.isArray(r.phases))
    return false;
  if (!hasRequiredScenarioPhases(r.scenarios, r.phases)) return false;
  const expectedPhases = new Set(
    r.scenarios.flatMap((scenario) => SCENARIO_PHASES[scenario] ?? []),
  );
  for (const [phaseName, phase] of Object.entries(r.phases)) {
    if (!expectedPhases.has(phaseName)) return false;
    if (!isValidPhase(phase, phaseName)) return false;
  }
  return true;
}

export function selectWinningInteractionEvent(events) {
  if (!Array.isArray(events) || events.length === 0) {
    return { winner: null, groupStart: null };
  }
  const byId = new Map();
  for (const e of events) {
    if (
      !e ||
      typeof e !== "object" ||
      typeof e.d !== "number" ||
      !Number.isFinite(e.d)
    ) {
      continue;
    }
    const id = e.id ?? Symbol("event");
    let group = byId.get(id);
    if (!group) {
      group = [];
      byId.set(id, group);
    }
    group.push(e);
  }
  let best = null;
  for (const group of byId.values()) {
    let winner = null;
    let groupStart = null;
    for (const e of group) {
      const start =
        typeof e.s === "number" && Number.isFinite(e.s) ? e.s : null;
      if (start !== null && (groupStart === null || start < groupStart)) {
        groupStart = start;
      }
      if (!winner || e.d > winner.d) {
        winner = e;
      } else if (e.d === winner.d && start !== null) {
        const prevStart =
          typeof winner.s === "number" && Number.isFinite(winner.s)
            ? winner.s
            : Number.POSITIVE_INFINITY;
        if (start < prevStart) winner = e;
      }
    }
    if (!winner) continue;
    if (!best || winner.d > best.winner.d) {
      best = { winner, groupStart };
    } else if (
      winner.d === best.winner.d &&
      groupStart !== null &&
      (best.groupStart === null || groupStart < best.groupStart)
    ) {
      best = { winner, groupStart };
    }
  }
  return best ?? { winner: null, groupStart: null };
}

export function computeEventTimingBreakdown(ev) {
  if (!ev || typeof ev !== "object") {
    return {
      inp: null,
      inputDelay: null,
      processing: null,
      presentation: null,
    };
  }
  const roundNonNeg = (v) =>
    typeof v === "number" && Number.isFinite(v)
      ? Math.max(0, Math.round(v))
      : null;
  return {
    inp: roundNonNeg(ev.d),
    inputDelay: roundNonNeg(ev.ps - ev.s),
    processing: roundNonNeg(ev.pe - ev.ps),
    presentation: roundNonNeg(ev.s + ev.d - ev.pe),
  };
}

export function buildJankCliOptions(
  defaultChrome = "/usr/bin/google-chrome",
  defaultOut = "perf/out/run",
) {
  return {
    scenario: { type: "string", default: "all" },
    runs: { type: "string", default: "1" },
    out: { type: "string", default: defaultOut },
    dist: { type: "string", default: "app/dist" },
    tag: { type: "string" },
    cpu: { type: "string", default: "4" },
    lat: { type: "string", default: "0" },
    net: { type: "boolean", default: false },
    trace: { type: "boolean", default: false },
    cpuprofile: { type: "boolean", default: false },
    react: { type: "boolean", default: false },
    screenshots: { type: "boolean", default: false },
    glass: { type: "string" },
    chrome: { type: "string", default: defaultChrome },
    port: { type: "string", default: "0" },
    help: { type: "boolean", short: "h", default: false },
  };
}

/** 从原始 CLI 参数提取 `--out`（与 Node `parseArgs` 共享同一选项表，遇到 `--help`/`-h` 返回 null）。 */
export function parseRawOutArg(rawArgs, defaultOut = "perf/out/run") {
  const options = buildJankCliOptions("/usr/bin/google-chrome", defaultOut);
  try {
    const { values } = parseArgs({
      options,
      allowPositionals: true,
      args: rawArgs,
    });
    return values.help ? null : values.out;
  } catch {
    const terminatorIdx = rawArgs.indexOf("--");
    const looseArgs =
      terminatorIdx === -1 ? rawArgs : rawArgs.slice(0, terminatorIdx);
    const { values, tokens } = parseArgs({
      options,
      allowPositionals: true,
      strict: false,
      tokens: true,
      args: looseArgs,
    });
    const isHelpToken = (arg) => {
      if (arg === "--help") return true;
      if (arg.length <= 1 || !arg.startsWith("-") || arg.startsWith("--")) {
        return false;
      }
      return (
        parseArgs({
          options: { help: options.help },
          allowPositionals: true,
          strict: false,
          args: [arg],
        }).values.help === true
      );
    };
    if (values.help === true || looseArgs.some(isHelpToken)) {
      return null;
    }
    let resolved = defaultOut;
    for (const token of tokens) {
      if (token.kind !== "option" || token.name !== "out") continue;
      if (typeof token.value !== "string") continue;
      if (
        !token.inlineValue &&
        token.value.length > 1 &&
        token.value.startsWith("-")
      ) {
        continue;
      }
      resolved = token.value;
    }
    return resolved;
  }
}

export function isValidSummary(summary, expectedScenarios) {
  if (!summary || typeof summary !== "object" || Array.isArray(summary)) {
    return false;
  }
  if (!Number.isInteger(summary.runs) || summary.runs <= 0) return false;
  if (
    summary.totalRuns !== undefined &&
    (!Number.isInteger(summary.totalRuns) || summary.totalRuns < summary.runs)
  ) {
    return false;
  }
  if (
    summary.invalidRuns !== undefined &&
    (!Number.isInteger(summary.invalidRuns) || summary.invalidRuns < 0)
  ) {
    return false;
  }
  if (!Array.isArray(summary.scenarios) || summary.scenarios.length === 0) {
    return false;
  }
  const summaryScenarioSet = new Set();
  for (const scenario of summary.scenarios) {
    if (
      typeof scenario !== "string" ||
      !Object.hasOwn(SCENARIO_PHASES, scenario) ||
      summaryScenarioSet.has(scenario)
    ) {
      return false;
    }
    summaryScenarioSet.add(scenario);
  }
  if (expectedScenarios !== undefined) {
    if (!Array.isArray(expectedScenarios) || expectedScenarios.length === 0) {
      return false;
    }
    const expectedScenarioSet = new Set();
    for (const expected of expectedScenarios) {
      if (
        typeof expected !== "string" ||
        !Object.hasOwn(SCENARIO_PHASES, expected) ||
        expectedScenarioSet.has(expected)
      ) {
        return false;
      }
      expectedScenarioSet.add(expected);
    }
    if (expectedScenarioSet.size !== summaryScenarioSet.size) {
      return false;
    }
    for (const expected of expectedScenarioSet) {
      if (!summaryScenarioSet.has(expected)) {
        return false;
      }
    }
  }
  if (
    !summary.phases ||
    typeof summary.phases !== "object" ||
    Array.isArray(summary.phases)
  ) {
    return false;
  }
  const requiredPhases = new Set(
    summary.scenarios.flatMap((scenario) => SCENARIO_PHASES[scenario] ?? []),
  );
  for (const requiredPhase of requiredPhases) {
    if (!Object.hasOwn(summary.phases, requiredPhase)) return false;
  }
  const entries = Object.entries(summary.phases);
  if (entries.length === 0) return false;
  for (const [phaseName, phase] of entries) {
    if (!KNOWN_PHASES.has(phaseName) || !requiredPhases.has(phaseName)) {
      return false;
    }
    if (!phase || typeof phase !== "object" || Array.isArray(phase)) {
      return false;
    }
    if (
      !Number.isInteger(phase.runs) ||
      phase.runs <= 0 ||
      phase.runs > summary.runs
    ) {
      return false;
    }
    for (const field of PHASE_REQUIRED_NUMERIC_FIELDS) {
      if (!isFiniteNonNeg(phase[field])) return false;
    }
    for (const field of SUMMARY_OPTIONAL_NUMERIC_FIELDS) {
      if (
        phase[field] !== undefined &&
        phase[field] !== null &&
        !isFiniteNonNeg(phase[field])
      ) {
        return false;
      }
    }
    if (
      !Array.isArray(phase.interactions) ||
      !phase.interactions.every(isValidInteraction)
    ) {
      return false;
    }
    if (phaseName === "stream" || phase.streamCheck !== undefined) {
      if (!isValidStreamCheck(phase.streamCheck)) return false;
    }
    if (
      phaseName === "stream" &&
      !phase.interactions.some((item) => item.label === "send")
    ) {
      return false;
    }
  }
  return true;
}

/** @param {any[]} runs results of runOnce() */
export function summarizeRuns(runs) {
  const validRuns = runs.filter(isValidRun);
  const invalidRuns = runs.length - validRuns.length;
  const scenarios =
    validRuns.length > 0
      ? [...new Set(validRuns.flatMap((r) => r.scenarios))]
      : Array.isArray(runs[0]?.scenarios)
        ? runs[0].scenarios
        : [];
  const phases = {};
  const names = [...new Set(validRuns.flatMap((r) => Object.keys(r.phases)))];
  for (const n of names) {
    const per = validRuns.map((r) => r.phases[n]).filter(Boolean);
    if (per.length === 0) continue;
    const ms = per.map(phaseMetrics);
    const keys = Object.keys(ms[0] || {});
    phases[n] = {
      runs: per.length,
      ...Object.fromEntries(keys.map((k) => [k, median(ms.map((m) => m[k]))])),
    };
    if (n === "stream") {
      phases[n].streamCheck = per.reduce(
        (worst, item) =>
          item.streamCheck.lastAssistantTextLen < worst.lastAssistantTextLen
            ? item.streamCheck
            : worst,
        per[0].streamCheck,
      );
    }
    const labels = [
      ...new Set(per.flatMap((p) => p.interactions.map((x) => x.label))),
    ];
    phases[n].interactions = labels.map((label) => {
      const xs = per
        .map((p) => p.interactions.find((x) => x.label === label))
        .filter(Boolean);
      const f = (k) => median(xs.map((x) => x[k]));
      return {
        label,
        inp: f("inp"),
        inputDelay: f("inputDelay"),
        processing: f("processing"),
        presentation: f("presentation"),
        firstFrameAfterChange: f("firstFrameAfterChange"),
        domSettled: f("domSettled"),
        fps1s: f("fps1s"),
        dropped1s: f("dropped1s"),
      };
    });
  }
  return {
    tag: validRuns[0]?.tag ?? runs[0]?.tag,
    runs: validRuns.length,
    totalRuns: runs.length,
    invalidRuns,
    scenarios,
    cpu: validRuns[0]?.cpu ?? runs[0]?.cpu,
    lat: validRuns[0]?.lat ?? runs[0]?.lat,
    idle: validRuns.at(-1)?.idle,
    phases,
  };
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        check: { type: "string" },
        scenarios: { type: "string" },
      },
      args: process.argv.slice(2),
      allowPositionals: false,
    }));
  } catch {
    console.error(
      "usage: node perf/summary.mjs --check <summary.json> [--scenarios=a,b]",
    );
    process.exit(2);
  }
  const target = values.check;
  if (!target || target.startsWith("--")) {
    console.error(
      "usage: node perf/summary.mjs --check <summary.json> [--scenarios=a,b]",
    );
    process.exit(2);
  }
  let expectedScenarios;
  if (values.scenarios !== undefined) {
    expectedScenarios = values.scenarios.split(",").map((s) => s.trim());
    if (
      expectedScenarios.length === 0 ||
      expectedScenarios.some((s) => s.length === 0)
    ) {
      console.error("invalid --scenarios: must list non-empty scenario names");
      process.exit(2);
    }
  }
  try {
    const raw = JSON.parse(fs.readFileSync(path.resolve(target), "utf8"));
    process.exit(isValidSummary(raw, expectedScenarios) ? 0 : 1);
  } catch {
    process.exit(1);
  }
}

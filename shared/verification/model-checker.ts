/**
 * 确定性有限状态空间模型检验器（BFS 广度优先穷举 + 最短反例路径生成）。
 *
 * 用于验证锁租约、权限授权/策略/审计、一次性审批门及聊天账本同步等核心状态机，
 * 对从初始状态出发的每个可达状态逐条检验不变式与无死锁活性。
 */

export interface ModelTransition<S> {
  /** 迁移动作名称（会出现在反例路径中）。 */
  name: string;
  /** 前置条件：返回 true 时才会在当前状态触发此动作。 */
  guard: (state: Readonly<S>) => boolean;
  /** 纯状态转移函数：返回新的状态快照，禁止原地修改入参。 */
  apply: (state: Readonly<S>) => S;
}

export interface ModelInvariant<S> {
  /** 不变式名称。 */
  name: string;
  /** 返回 true 表示满足；返回 false 或非空失败说明字符串表示违背不变式。 */
  check: (state: Readonly<S>) => boolean | string;
}

export interface StateModel<S> {
  name: string;
  initial: () => S;
  canonicalize: (state: Readonly<S>) => string;
  transitions: readonly ModelTransition<S>[];
  invariants: readonly ModelInvariant<S>[];
  /** 合法终止状态判定：返回 true 时允许没有任何后继迁移动作而不视作死锁。 */
  isTerminal?: (state: Readonly<S>) => boolean;
  /** 是否允许在非终止状态下出现「零可用动作」而不报死锁（默认 false）。 */
  allowStutterWhenNoEnabledTransition?: boolean;
}

export interface ModelCheckOptions {
  /** 防止状态空间爆炸的安全上限（默认 20_000）。 */
  maxStates?: number;
}

export interface Counterexample<S> {
  kind: "invariant" | "deadlock" | "state_limit";
  failedInvariant?: string;
  detail: string;
  actions: string[];
  states: S[];
}

export interface ModelCheckResult<S> {
  ok: boolean;
  exploredStates: number;
  exploredTransitions: number;
  /** Count of how many times each declared transition fired during exploration. */
  firedTransitions: Record<string, number>;
  /** Declared transition names whose guard never fired (detects dead model branches). */
  deadTransitions: string[];
  counterexample?: Counterexample<S>;
}

const DEFAULT_MAX_STATES = 20_000;

function checkStateInvariants<S>(
  invariants: readonly ModelInvariant<S>[],
  state: Readonly<S>,
): { failedInvariant: string; detail: string } | null {
  for (let i = 0; i < invariants.length; i++) {
    const inv = invariants[i];
    if (!inv) continue;
    const verdict = inv.check(state);
    if (verdict !== true) {
      const detail =
        typeof verdict === "string" && verdict.trim().length > 0
          ? verdict
          : `违反不变式 "${inv.name}"`;
      return { failedInvariant: inv.name, detail };
    }
  }
  return null;
}

function reconstructCounterexamplePath<S>(
  qStates: readonly S[],
  qParents: readonly number[],
  qActions: readonly string[],
  nodeIndex: number,
  extra?: { action: string; state: S },
): { actions: string[]; states: S[] } {
  const actionsRev: string[] = [];
  const statesRev: S[] = [];
  if (extra) {
    actionsRev.push(extra.action);
    statesRev.push(extra.state);
  }
  let cursor = nodeIndex;
  while (cursor >= 0) {
    if (cursor in qStates) statesRev.push(qStates[cursor] as S);
    const parent = qParents[cursor] ?? -1;
    if (parent >= 0 && cursor in qActions) {
      actionsRev.push(qActions[cursor] as string);
    }
    cursor = parent;
  }
  actionsRev.reverse();
  statesRev.reverse();
  return { actions: actionsRev, states: statesRev };
}

/** 对给定状态机执行确定性广度优先可达性分析，返回是否全部通过及最短反例。 */
export function exploreModel<S>(
  model: StateModel<S>,
  options: ModelCheckOptions = {},
): ModelCheckResult<S> {
  const maxStates = options.maxStates ?? DEFAULT_MAX_STATES;
  const initState = model.initial();
  const visited = new Set<string>([model.canonicalize(initState)]);

  const initFailure = checkStateInvariants(model.invariants, initState);
  const firedTransitions: Record<string, number> = {};
  for (const transition of model.transitions) {
    firedTransitions[transition.name] = 0;
  }
  const deadList = (): string[] =>
    model.transitions
      .filter((t) => (firedTransitions[t.name] ?? 0) === 0)
      .map((t) => t.name);

  if (initFailure) {
    return {
      ok: false,
      exploredStates: 1,
      exploredTransitions: 0,
      firedTransitions,
      deadTransitions: deadList(),
      counterexample: {
        kind: "invariant",
        failedInvariant: initFailure.failedInvariant,
        detail: initFailure.detail,
        actions: [],
        states: [initState],
      },
    };
  }

  const qStates: S[] = [initState];
  const qParents: number[] = [-1];
  const qActions: string[] = [""];
  const transitions = model.transitions;
  const invariants = model.invariants;
  let exploredTransitions = 0;

  const failTrace = (head: number, extra?: { action: string; state: S }) =>
    reconstructCounterexamplePath(qStates, qParents, qActions, head, extra);

  for (let head = 0; head < qStates.length; head++) {
    if (!(head in qStates)) continue;
    const currentState = qStates[head] as S;

    let enabledCount = 0;
    for (let t = 0; t < transitions.length; t++) {
      const transition = transitions[t];
      if (!transition?.guard(currentState)) continue;
      enabledCount++;
      exploredTransitions++;
      firedTransitions[transition.name] =
        (firedTransitions[transition.name] ?? 0) + 1;

      const nextState = transition.apply(currentState);
      const failure = checkStateInvariants(invariants, nextState);
      if (failure) {
        return {
          ok: false,
          exploredStates:
            visited.size + (visited.has(model.canonicalize(nextState)) ? 0 : 1),
          exploredTransitions,
          firedTransitions,
          deadTransitions: deadList(),
          counterexample: {
            kind: "invariant",
            failedInvariant: failure.failedInvariant,
            detail: failure.detail,
            ...failTrace(head, { action: transition.name, state: nextState }),
          },
        };
      }

      const key = model.canonicalize(nextState);
      if (visited.has(key)) continue;

      if (visited.size >= maxStates) {
        return {
          ok: false,
          exploredStates: visited.size,
          exploredTransitions,
          firedTransitions,
          deadTransitions: deadList(),
          counterexample: {
            kind: "state_limit",
            detail: `可达状态数超过上限 ${maxStates}`,
            ...failTrace(head, { action: transition.name, state: nextState }),
          },
        };
      }

      visited.add(key);
      qStates.push(nextState);
      qParents.push(head);
      qActions.push(transition.name);
    }

    const isTerminal = model.isTerminal?.(currentState) ?? false;
    if (
      enabledCount === 0 &&
      !isTerminal &&
      !model.allowStutterWhenNoEnabledTransition
    ) {
      return {
        ok: false,
        exploredStates: visited.size,
        exploredTransitions,
        firedTransitions,
        deadTransitions: deadList(),
        counterexample: {
          kind: "deadlock",
          detail: "状态机在非终止状态下没有任何可执行迁移动作（死锁）",
          ...failTrace(head),
        },
      };
    }
  }

  return {
    ok: true,
    exploredStates: visited.size,
    exploredTransitions,
    firedTransitions,
    deadTransitions: deadList(),
  };
}

/** 断言模型检验通过；失败时抛出含最短反例动作序列的 Error。 */
export function assertModelHolds<S>(
  model: StateModel<S>,
  options?: ModelCheckOptions,
): ModelCheckResult<S> {
  const result = exploreModel(model, options);
  if (!result.ok) {
    const ce = result.counterexample;
    const pathText =
      ce && ce.actions.length > 0 ? ce.actions.join(" -> ") : "<initial>";
    const tag = ce?.failedInvariant ?? ce?.kind ?? "unknown";
    throw new Error(
      `模型检验失败 [${model.name}] (${tag}): ${ce?.detail ?? ""}；最短反例路径: ${pathText}`,
    );
  }
  return result;
}

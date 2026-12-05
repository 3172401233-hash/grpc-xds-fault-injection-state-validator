// 对一批 RPC 执行轨迹做离线分析：
// 1. 重复注入（同一 RPC 同时命中 delay 和 abort）
// 2. 无效果规则（从未影响任何 RPC 的 filter/fault 规则）
// 3. 恢复顺序（从当前故障配置安全回退的步骤序列）

export function findDuplicateInjections(traces) {
  return traces
    .filter((trace) => trace.fault.delayed && trace.fault.aborted)
    .map((trace) => ({
      rpcId: trace.rpcId,
      version: trace.version,
      delayMs: trace.fault.delayMs,
      abortStatus: trace.fault.status,
    }));
}

export function findIneffectiveRules(config, traces) {
  const ineffective = [];

  for (const filter of config.filters ?? []) {
    const evaluated = traces.filter((trace) =>
      trace.filters.some((entry) => entry.name === filter.name),
    );
    const everMatched = evaluated.some((trace) =>
      trace.filters.some((entry) => entry.name === filter.name && entry.matched),
    );
    if (evaluated.length === 0) {
      ineffective.push({ rule: filter.name, kind: 'filter', reason: 'never-evaluated' });
    } else if (!everMatched) {
      ineffective.push({ rule: filter.name, kind: 'filter', reason: 'never-matched' });
    }
  }

  const { delay, abort } = config.fault ?? {};
  if (delay) {
    if (delay.percentage === 0) {
      ineffective.push({ rule: 'delay', kind: 'fault', reason: 'zero-percentage' });
    } else if (!traces.some((trace) => trace.fault.delayed)) {
      ineffective.push({ rule: 'delay', kind: 'fault', reason: 'never-fired' });
    }
  }
  if (abort) {
    if (abort.percentage === 0) {
      ineffective.push({ rule: 'abort', kind: 'fault', reason: 'zero-percentage' });
    } else if (!traces.some((trace) => trace.fault.aborted)) {
      ineffective.push({ rule: 'abort', kind: 'fault', reason: 'never-fired' });
    }
  }

  return ineffective;
}

// 恢复顺序：先停 abort（止血错误），再排空在途 delay，最后回退资源版本。
export function planRecoveryOrder(config) {
  const steps = [];
  const { delay, abort } = config.fault ?? {};

  if (abort && abort.percentage > 0) {
    steps.push({
      order: steps.length + 1,
      action: 'set-abort-percentage-0',
      reason: '停止产生新的错误响应',
    });
  }
  if (delay && delay.percentage > 0) {
    steps.push({
      order: steps.length + 1,
      action: 'drain-in-flight-delays',
      reason: '等待已被延迟的在途 RPC 完成',
    });
    steps.push({
      order: steps.length + 1,
      action: 'set-delay-percentage-0',
      reason: '停止注入新的延迟',
    });
  }
  steps.push({
    order: steps.length + 1,
    action: 'rollback-resource-version',
    reason: `回退到 version ${config.version} 之前的已知良好配置`,
  });
  return steps;
}

export function analyzeRun(config, traces) {
  return {
    duplicateInjections: findDuplicateInjections(traces),
    ineffectiveRules: findIneffectiveRules(config, traces),
    recoveryOrder: planRecoveryOrder(config),
  };
}

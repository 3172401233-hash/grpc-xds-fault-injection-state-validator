// xDS 故障注入 filter 状态机。
// 纯本地模拟：不连接控制面，仅根据输入的 route/filter/fault/版本配置
// 计算每个 RPC 的执行结果。

export const RpcState = Object.freeze({
  RECEIVED: 'RECEIVED',
  FILTERING: 'FILTERING',
  SHORT_CIRCUITED: 'SHORT_CIRCUITED',
  FAULT_EVAL: 'FAULT_EVAL',
  DELAYED: 'DELAYED',
  ABORTED: 'ABORTED',
  PASSED: 'PASSED',
});

// FNV-1a，保证同一 rpcId 在比例变化前后得到确定性的判定桶。
export function hashBucket(rpcId) {
  let hash = 0x811c9dc5;
  const text = String(rpcId);
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.codePointAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % 100;
}

function normalizeFault(fault = {}) {
  const delay = fault.delay
    ? { ms: fault.delay.ms ?? 0, percentage: fault.delay.percentage ?? 0 }
    : null;
  const abort = fault.abort
    ? { status: fault.abort.status ?? 503, percentage: fault.abort.percentage ?? 0 }
    : null;
  return { delay, abort };
}

export class FaultInjectionEngine {
  #config = null;
  #history = new Map();

  // config: { version, route, filters: [{ name, type: 'header', key, value }],
  //           fault: { delay: { ms, percentage }, abort: { status, percentage } } }
  constructor(initialConfig = null) {
    if (initialConfig) {
      this.update(initialConfig);
    }
  }

  get version() {
    return this.#config ? this.#config.version : null;
  }

  get config() {
    return this.#config;
  }

  // 应用新版本配置；版本号不前进（滞后/乱序）时拒绝，防止旧配置覆盖新配置。
  update(config) {
    if (!config || typeof config.version !== 'number') {
      return { applied: false, reason: 'invalid-config' };
    }
    if (this.#config && config.version <= this.#config.version) {
      return {
        applied: false,
        reason: 'stale-version',
        currentVersion: this.#config.version,
        rejectedVersion: config.version,
      };
    }
    this.#config = {
      version: config.version,
      route: config.route ?? '*',
      filters: (config.filters ?? []).map((filter) => ({ ...filter })),
      fault: normalizeFault(config.fault),
    };
    this.#history.set(config.version, structuredClone(this.#config));
    return { applied: true, version: config.version };
  }

  // 版本回退：恢复到历史版本。回退本身视为一次新版本应用，
  // 避免回退后的配置再被滞后的推送覆盖。
  rollback(targetVersion) {
    const snapshot = this.#history.get(targetVersion);
    if (!snapshot) {
      return { applied: false, reason: 'unknown-version', targetVersion };
    }
    const restored = structuredClone(snapshot);
    restored.version = Math.max(this.#config.version + 1, targetVersion);
    this.#config = restored;
    this.#history.set(restored.version, structuredClone(restored));
    return { applied: true, restoredFrom: targetVersion, version: restored.version };
  }

  // 执行单个 RPC，返回完整状态轨迹。
  // rpc: { id, headers: { ... } }
  execute(rpc) {
    if (!this.#config) {
      throw new Error('engine has no config; call update() first');
    }
    const trace = {
      rpcId: rpc.id,
      version: this.#config.version,
      states: [RpcState.RECEIVED, RpcState.FILTERING],
      filters: [],
      fault: { delayed: false, delayMs: 0, aborted: false, status: null },
      outcome: null,
    };

    // 阶段 1：filter chain。任一 filter 不匹配即短路，
    // 后续 filter 与故障注入都不再评估。
    for (const filter of this.#config.filters) {
      const matched = this.#matchFilter(filter, rpc);
      trace.filters.push({ name: filter.name, matched });
      if (!matched) {
        trace.states.push(RpcState.SHORT_CIRCUITED, RpcState.PASSED);
        trace.outcome = 'skipped-by-filter';
        return trace;
      }
    }

    // 阶段 2：故障注入评估。顺序与数据面一致：先 delay 后 abort。
    trace.states.push(RpcState.FAULT_EVAL);
    const bucket = hashBucket(rpc.id);
    const { delay, abort } = this.#config.fault;

    if (delay && delay.percentage > 0 && bucket < delay.percentage) {
      trace.fault.delayed = true;
      trace.fault.delayMs = delay.ms;
      trace.states.push(RpcState.DELAYED);
    }
    if (abort && abort.percentage > 0 && bucket < abort.percentage) {
      trace.fault.aborted = true;
      trace.fault.status = abort.status;
      trace.states.push(RpcState.ABORTED);
      trace.outcome = trace.fault.delayed ? 'delayed+aborted' : 'aborted';
      return trace;
    }

    trace.states.push(RpcState.PASSED);
    trace.outcome = trace.fault.delayed ? 'delayed' : 'passed';
    return trace;
  }

  executeAll(rpcs) {
    return rpcs.map((rpc) => this.execute(rpc));
  }

  #matchFilter(filter, rpc) {
    if (filter.type === 'header') {
      const headers = rpc.headers ?? {};
      return headers[filter.key] === filter.value;
    }
    // 未知 filter 类型视为匹配，避免误短路。
    return true;
  }
}

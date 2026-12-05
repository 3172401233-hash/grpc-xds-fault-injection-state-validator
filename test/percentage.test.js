import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FaultInjectionEngine, hashBucket } from '../src/stateMachine.js';
import { analyzeRun } from '../src/analyzer.js';

function makeConfig(version, abortPercentage, delayPercentage = 0) {
  return {
    version,
    route: 'svc.Echo/Ping',
    filters: [],
    fault: {
      delay: { ms: 150, percentage: delayPercentage },
      abort: { status: 503, percentage: abortPercentage },
    },
  };
}

const rpcIds = Array.from({ length: 200 }, (_, index) => `rpc-${index}`);

test('hashBucket 对同一 rpcId 确定且落在 [0, 100)', () => {
  for (const id of rpcIds) {
    const bucket = hashBucket(id);
    assert.equal(bucket, hashBucket(id));
    assert.ok(bucket >= 0 && bucket < 100);
  }
});

test('0% 比例无任何故障，100% 比例全部 abort', () => {
  const rpcs = rpcIds.map((id) => ({ id, headers: {} }));

  const none = new FaultInjectionEngine(makeConfig(1, 0));
  assert.ok(none.executeAll(rpcs).every((trace) => trace.outcome === 'passed'));

  const all = new FaultInjectionEngine(makeConfig(1, 100));
  assert.ok(all.executeAll(rpcs).every((trace) => trace.outcome === 'aborted'));
});

test('比例更新后仅新命中桶的 RPC 行为改变，且结果可复现', () => {
  const engine = new FaultInjectionEngine(makeConfig(1, 10));
  const rpcs = rpcIds.map((id) => ({ id, headers: {} }));

  const before = engine.executeAll(rpcs);
  const abortsBefore = before.filter((trace) => trace.fault.aborted).length;
  assert.ok(abortsBefore > 0 && abortsBefore < rpcs.length);

  engine.update(makeConfig(2, 50));
  const after = engine.executeAll(rpcs);
  const abortsAfter = after.filter((trace) => trace.fault.aborted).length;
  assert.ok(abortsAfter > abortsBefore);

  // 旧配置下已 abort 的 RPC 在新比例下仍 abort（桶位单调）。
  for (let index = 0; index < rpcs.length; index += 1) {
    if (before[index].fault.aborted) {
      assert.ok(after[index].fault.aborted);
    }
    assert.equal(after[index].version, 2);
  }

  // 相同输入重放结果一致。
  const replay = engine.executeAll(rpcs);
  assert.deepEqual(replay, after);
});

test('比例切换导致同批 RPC 日志不一致：部分延迟、部分 abort', () => {
  const engine = new FaultInjectionEngine(makeConfig(1, 0, 30));
  const rpcs = rpcIds.map((id) => ({ id, headers: {} }));
  const delayedOnly = engine.executeAll(rpcs);
  assert.ok(delayedOnly.every((trace) => trace.outcome === 'delayed' || trace.outcome === 'passed'));

  engine.update(makeConfig(2, 20, 30));
  const mixed = engine.executeAll(rpcs);
  const outcomes = new Set(mixed.map((trace) => trace.outcome));
  assert.ok(outcomes.has('delayed+aborted'));
  assert.ok(outcomes.has('delayed') || outcomes.has('passed'));

  const report = analyzeRun(engine.config, mixed);
  assert.ok(report.duplicateInjections.length > 0);
});

test('百分比为 0 的故障规则被标记为无效果', () => {
  const engine = new FaultInjectionEngine(makeConfig(1, 100, 0));
  const traces = engine.executeAll(rpcIds.slice(0, 10).map((id) => ({ id, headers: {} })));
  const report = analyzeRun(engine.config, traces);
  const delayRule = report.ineffectiveRules.find((rule) => rule.rule === 'delay');
  assert.equal(delayRule.reason, 'zero-percentage');
});

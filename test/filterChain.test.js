import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FaultInjectionEngine, RpcState } from '../src/stateMachine.js';
import { analyzeRun } from '../src/analyzer.js';

const baseConfig = {
  version: 1,
  route: 'svc.Echo/Ping',
  filters: [
    { name: 'env-filter', type: 'header', key: 'x-env', value: 'canary' },
    { name: 'tenant-filter', type: 'header', key: 'x-tenant', value: 'beta' },
  ],
  fault: {
    delay: { ms: 200, percentage: 100 },
    abort: { status: 503, percentage: 100 },
  },
};

test('header 全部匹配时进入故障评估，先 delay 后 abort', () => {
  const engine = new FaultInjectionEngine(baseConfig);
  const trace = engine.execute({
    id: 'rpc-1',
    headers: { 'x-env': 'canary', 'x-tenant': 'beta' },
  });
  assert.equal(trace.outcome, 'delayed+aborted');
  assert.deepEqual(trace.states, [
    RpcState.RECEIVED,
    RpcState.FILTERING,
    RpcState.FAULT_EVAL,
    RpcState.DELAYED,
    RpcState.ABORTED,
  ]);
  assert.equal(trace.fault.delayMs, 200);
  assert.equal(trace.fault.status, 503);
});

test('首个 filter 不匹配即短路，后续 filter 与故障均不评估', () => {
  const engine = new FaultInjectionEngine(baseConfig);
  const trace = engine.execute({ id: 'rpc-2', headers: { 'x-env': 'prod' } });
  assert.equal(trace.outcome, 'skipped-by-filter');
  assert.deepEqual(trace.filters, [{ name: 'env-filter', matched: false }]);
  assert.ok(trace.states.includes(RpcState.SHORT_CIRCUITED));
  assert.equal(trace.fault.delayed, false);
  assert.equal(trace.fault.aborted, false);
});

test('第二个 filter 短路时保留第一个 filter 的评估记录', () => {
  const engine = new FaultInjectionEngine(baseConfig);
  const trace = engine.execute({
    id: 'rpc-3',
    headers: { 'x-env': 'canary', 'x-tenant': 'ga' },
  });
  assert.equal(trace.outcome, 'skipped-by-filter');
  assert.deepEqual(trace.filters, [
    { name: 'env-filter', matched: true },
    { name: 'tenant-filter', matched: false },
  ]);
});

test('分析器报告重复注入与恢复顺序', () => {
  const engine = new FaultInjectionEngine(baseConfig);
  const traces = engine.executeAll([
    { id: 'rpc-1', headers: { 'x-env': 'canary', 'x-tenant': 'beta' } },
    { id: 'rpc-2', headers: { 'x-env': 'prod' } },
  ]);
  const report = analyzeRun(engine.config, traces);
  assert.equal(report.duplicateInjections.length, 1);
  assert.equal(report.duplicateInjections[0].rpcId, 'rpc-1');
  const actions = report.recoveryOrder.map((step) => step.action);
  assert.deepEqual(actions, [
    'set-abort-percentage-0',
    'drain-in-flight-delays',
    'set-delay-percentage-0',
    'rollback-resource-version',
  ]);
});

test('从不匹配的 filter 被标记为无效果规则', () => {
  const engine = new FaultInjectionEngine(baseConfig);
  const traces = engine.executeAll([
    { id: 'rpc-1', headers: { 'x-env': 'prod' } },
    { id: 'rpc-2', headers: { 'x-env': 'prod' } },
  ]);
  const report = analyzeRun(engine.config, traces);
  const tenantRule = report.ineffectiveRules.find((rule) => rule.rule === 'tenant-filter');
  assert.equal(tenantRule.reason, 'never-evaluated');
  const delayRule = report.ineffectiveRules.find((rule) => rule.rule === 'delay');
  assert.equal(delayRule.reason, 'never-fired');
});

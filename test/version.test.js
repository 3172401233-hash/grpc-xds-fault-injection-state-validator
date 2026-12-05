import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FaultInjectionEngine } from '../src/stateMachine.js';

function makeConfig(version, abortPercentage) {
  return {
    version,
    route: 'svc.Echo/Ping',
    filters: [],
    fault: { abort: { status: 503, percentage: abortPercentage } },
  };
}

test('滞后的版本推送被拒绝，当前配置不受影响', () => {
  const engine = new FaultInjectionEngine(makeConfig(5, 100));
  const result = engine.update(makeConfig(3, 0));
  assert.equal(result.applied, false);
  assert.equal(result.reason, 'stale-version');
  assert.equal(result.currentVersion, 5);
  assert.equal(engine.version, 5);

  const trace = engine.execute({ id: 'rpc-1', headers: {} });
  assert.equal(trace.outcome, 'aborted');
  assert.equal(trace.version, 5);
});

test('相同版本号的重复推送同样被拒绝', () => {
  const engine = new FaultInjectionEngine(makeConfig(2, 0));
  const result = engine.update(makeConfig(2, 100));
  assert.equal(result.applied, false);
  assert.equal(result.reason, 'stale-version');
  assert.equal(engine.execute({ id: 'rpc-1', headers: {} }).outcome, 'passed');
});

test('版本回退恢复历史配置，且回退后仍拒绝滞后推送', () => {
  const engine = new FaultInjectionEngine(makeConfig(1, 0));
  engine.update(makeConfig(2, 100));
  assert.equal(engine.execute({ id: 'rpc-1', headers: {} }).outcome, 'aborted');

  const rollback = engine.rollback(1);
  assert.equal(rollback.applied, true);
  assert.equal(rollback.restoredFrom, 1);
  assert.ok(engine.version > 2);
  assert.equal(engine.execute({ id: 'rpc-1', headers: {} }).outcome, 'passed');

  // 回退前的旧版本（2）现在已滞后，必须被拒绝。
  const stale = engine.update(makeConfig(2, 100));
  assert.equal(stale.applied, false);
  assert.equal(engine.execute({ id: 'rpc-1', headers: {} }).outcome, 'passed');
});

test('回退到未知版本失败', () => {
  const engine = new FaultInjectionEngine(makeConfig(1, 0));
  const result = engine.rollback(99);
  assert.equal(result.applied, false);
  assert.equal(result.reason, 'unknown-version');
});

test('版本序列推进时每个 RPC 轨迹都记录生效版本', () => {
  const engine = new FaultInjectionEngine(makeConfig(1, 0));
  const rpc = { id: 'rpc-1', headers: {} };
  assert.equal(engine.execute(rpc).version, 1);
  engine.update(makeConfig(2, 100));
  assert.equal(engine.execute(rpc).version, 2);
  engine.rollback(1);
  const restoredVersion = engine.version;
  assert.equal(engine.execute(rpc).version, restoredVersion);
});

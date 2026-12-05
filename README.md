# grpc-xds-fault-injection-state-validator

验证 xDS 故障注入、过滤器和恢复。

## 说明

本项目是一个**纯本地的 filter 状态机模拟器**：不连接任何 xDS 控制面，
不发起网络请求。所有 route、filter chain、abort/delay 故障规则、百分比、
header 和资源版本都作为输入直接构造，用于离线复现"故障注入比例变化后，
部分 RPC 被延迟、另一些在 header filter 之后才收到 abort、错误日志不一致"
的场景，并验证恢复流程。

要求 Node.js >= 24.16.0。

## 结构

- `src/stateMachine.js` — `FaultInjectionEngine`：
  - 状态机：`RECEIVED → FILTERING → (SHORT_CIRCUITED | FAULT_EVAL → DELAYED → ABORTED) → PASSED`
  - filter chain 按序评估，任一 header filter 不匹配即短路，后续 filter 与故障注入不再评估
  - 故障评估顺序与数据面一致：先 delay 后 abort
  - 百分比判定使用 FNV-1a 哈希桶（`hashBucket(rpcId) % 100`），同一 RPC 在比例变化前后结果确定且桶位单调
  - 版本管理：`update()` 拒绝版本号不前进的滞后/乱序推送；`rollback()` 恢复历史版本，回退本身生成新版本号，避免被旧推送覆盖
- `src/analyzer.js` — 离线分析执行轨迹：
  - `findDuplicateInjections`：同一 RPC 同时命中 delay + abort 的重复注入
  - `findIneffectiveRules`：无效果规则（百分比为 0、filter 从未匹配、故障从未触发）
  - `planRecoveryOrder`：恢复顺序（abort 比例归零 → 排空在途延迟 → delay 比例归零 → 回退资源版本）

## 测试

```sh
node --test
```

`node:test` 覆盖三组场景：

- `test/filterChain.test.js` — filter 链短路、评估顺序、重复注入与恢复顺序报告
- `test/percentage.test.js` — 比例切换（0%/100%/中间比例）、切换后日志不一致、结果可复现
- `test/version.test.js` — 版本滞后拒绝、重复版本拒绝、版本回退及回退后的滞后防护

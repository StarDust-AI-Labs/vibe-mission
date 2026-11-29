import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { classifyRoute } from '../channels/ingress/router.mjs';
import { buildEntryHandler } from '../core/src/entry.mjs';
import { percentile } from '../core/src/metrics.mjs';
import { openStore } from '../core/src/store.mjs';

const store = openStore(':memory:');
const a = store.insertTask({ title: '分享页', status: 'running', session_id: 'share-session' }).id;
const b = store.insertTask({ title: '支付页', status: 'running', session_id: 'payment-session' }).id;
const now = Date.now();
const handle = buildEntryHandler(store);
const samples = [
  ['带号修订', `#${a} 只改手机端`, [a], null, a],
  ['带号续做', `#${b} 继续改支付页`, [a], null, b],
  ['引用原卡片', '换成方案 B', [a, b], a, a],
  ['自然补充', '只改手机端', [a], null, a],
  ['撤销原要求', '刚才横屏那条先取消', [a], null, a],
  ['承接尺寸', '改成 16 像素', [a], null, a],
  ['补图', '再补一张图', [b], null, b],
  ['接受建议', '就按方案 B', [b], null, b],
  ['双任务歧义', '只改手机端', [a, b], null, 'clarify'],
  ['无活跃候选', '继续改', [], null, 'clarify'],
  ['显式与引用冲突', `#${b} 改字号`, [a, b], a, 'clarify'],
  ['两个编号歧义', `#${a} 对比 #${b} 的截图`, [a, b], null, 'clarify'],
  ['明确新任务', '另外帮我修登录页', [a], null, 'pass'],
  ['任务状态', `#${a} 进度如何？`, [a], null, 'pass'],
  ['结案语句', `#${a} 通过`, [a], null, 'pass'],
];

let followups = 0;
let oldHits = 0;
let newHits = 0;
let wrongTargets = 0;
let blockedAmbiguities = 0;
const timings = [];
for (const [name, text, bindings, quoted, expected] of samples) {
  const scope = name;
  for (const taskId of bindings) store.bindEntrySession({ entrySessionId: scope, taskId, now });
  const baseline = classifyRoute({ text, meta: { quoted: Boolean(quoted) } });
  const input = { scope, message_id: '1', text, quoted_task_id: quoted };
  const start = performance.now();
  const received = handle({ ...input, operation: 'receive' }).message;
  timings.push(performance.now() - start);

  if (typeof expected === 'number') {
    followups += 1;
    if (baseline.route === 'dispatch' && !baseline.needAsk && baseline.slots.taskRef === expected) oldHits += 1;
    const claim = handle({ ...input, operation: 'claim' });
    const expectedSession = store.getTask(expected).session_id;
    if (claim.claimed && claim.message.target_session_id === expectedSession) {
      newHits += 1;
      handle({ ...input, operation: 'finish', claim_token: claim.claim_token, outcome: 'sent' });
      assert.equal(handle({ ...input, operation: 'receive' }).duplicate, true);
      assert.equal(handle({ ...input, operation: 'claim' }).claimed, false);
    } else if (claim.claimed) {
      wrongTargets += 1;
    }
  } else {
    assert.equal(received.status, expected, name);
    if (expected === 'clarify') blockedAmbiguities += 1;
  }
}
store.close();
assert.equal(newHits, followups);
assert.equal(wrongTargets, 0);
console.log(JSON.stringify({
  samples: samples.length,
  labelledFollowups: followups,
  baselineRuleHits: oldHits,
  currentSimulatedDeliveries: newHits,
  wrongTargets,
  blockedAmbiguities,
  duplicateRedeliveries: 0,
  localReceiveP95Ms: Number(percentile(timings, 0.95).toFixed(3)),
}, null, 2));

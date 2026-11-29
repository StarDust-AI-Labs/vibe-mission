import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { notifyWatchdog, renderWatchdogMessage, watchdogKey, suppressionKey } from '../feishu/notify.mjs';

const stall = {
  type: 'session_stall',
  object: '#39 支付对账（sess_aaa-1234）',
  severity: 'immediate',
  evidence: '最后一条事件 turn.failed @ 2026-11-28T02:00:11Z（距今 40 分钟，阈值 10 分钟）',
  suggestedAction: '通知 owner 处理：被盯会话已停摆（判据见证据），由 owner 决定跟进方式',
};
const ciFailed = {
  type: 'ci_failed',
  object: 'o/n#feat/watchdog',
  severity: 'immediate',
  evidence: 'PR #44 CI 失败，https://x/run/9',
  suggestedAction: '通知 owner 处理：CI 失败（证据含失败 check 链接），由 owner 决定返修安排',
};
const unseen = {
  type: 'session_unseen',
  object: 'C:/log',
  severity: 'daily', // daily 只进报告，不推送
  evidence: '今日与昨日日志中均无该 sessionId',
  suggestedAction: '通知 owner 处理：核对 sessionId 配置',
};

function fakeSend(calls = []) {
  return (message, userId, dryRun) => {
    calls.push({ message, userId, dryRun });
    return { ok: true, data: { message_id: 'om_test_1' } };
  };
}

function freshStatePath() {
  const dir = mkdtempSync(join(tmpdir(), 'wd-notify-'));
  return join(dir, 'suppress-state.json');
}

test('renderWatchdogMessage：聚合多条发现，含类型/对象/证据/建议', () => {
  const msg = renderWatchdogMessage([stall, ciFailed], { generatedAt: '2026-11-28T06:40:00Z' });
  assert.match(msg, /【VibeMission 看门狗】2 条发现需要 owner 处理/);
  assert.match(msg, /报告时间：2026-11-28T06:40:00Z/);
  assert.match(msg, /\[session_stall\] #39 支付对账/);
  assert.match(msg, /证据：.*turn\.failed/);
  assert.match(msg, /建议：通知 owner 处理/);
  assert.match(msg, /\[ci_failed\] o\/n#feat\/watchdog/);
});

test('P2-2：suppressionKey 带故障指纹——无指纹退回 watchdogKey（向后兼容）', () => {
  assert.equal(suppressionKey(stall), watchdogKey(stall));
  const fp = { ...stall, fingerprint: '2026-11-28T02:00:11Z' };
  assert.equal(suppressionKey(fp), `${watchdogKey(stall)}@2026-11-28T02:00:11Z`);
});

test('notifyWatchdog：只推 immediate；daily 不打扰', () => {
  const calls = [];
  const r = notifyWatchdog({
    findings: [stall, ciFailed, unseen],
    userId: 'ou_owner',
    send: fakeSend(calls),
  });
  assert.equal(r.sent, true);
  assert.equal(calls.length, 1);
  assert.ok(!calls[0].message.includes('session_unseen'), 'daily 级不进推送');
  assert.deepEqual(r.keys, [watchdogKey(stall), watchdogKey(ciFailed)]);
});

test('notifyWatchdog：suppressKeys 跨轮幂等——同一发现已推过则不重复打扰', () => {
  const calls = [];
  const suppress = [watchdogKey(stall), watchdogKey(ciFailed)];
  const r = notifyWatchdog({ findings: [stall, ciFailed, unseen], userId: 'ou_owner', suppressKeys: suppress, send: fakeSend(calls) });
  assert.equal(r.sent, false);
  assert.equal(calls.length, 0);
  assert.equal(r.reason, 'suppressed');

  // 新发现出现 → 只推新的那条
  const calls2 = [];
  const r2 = notifyWatchdog({
    findings: [stall, ciFailed, unseen, { ...stall, object: '#41 书页渲染（sess_new-1）' }],
    userId: 'ou_owner',
    suppressKeys: suppress,
    send: fakeSend(calls2),
  });
  assert.equal(r2.sent, true);
  assert.equal(calls2.length, 1);
  assert.match(calls2[0].message, /#41 书页渲染/);
  assert.ok(!calls2[0].message.includes('#39 支付对账'));
});

test('notifyWatchdog：无 immediate 发现 / 缺收件人时不发送', () => {
  const calls = [];
  const none = notifyWatchdog({ findings: [unseen], userId: 'ou_owner', send: fakeSend(calls) });
  assert.equal(none.sent, false);
  assert.equal(none.reason, 'none-immediate');

  const noUser = notifyWatchdog({ findings: [stall], send: fakeSend(calls) });
  assert.equal(noUser.sent, false);
  assert.equal(noUser.reason, 'recipient-missing');
  assert.equal(calls.length, 0);
});

// ---- P2-1：只有发送成功才返回可提交 keys --------------------------------------

test('P2-1：发送失败 → keys 为空（保留待重试），下一轮重试不吞报', () => {
  const r1 = notifyWatchdog({ findings: [stall], userId: 'ou_owner', send: () => ({ ok: false, error: 'lark down' }) });
  assert.equal(r1.sent, false);
  assert.equal(r1.reason, 'send-failed');
  assert.deepEqual(r1.keys, [], '发送失败不得返回可提交 keys');

  // 上一轮失败没有误提交抑制 → 下一轮照常重试
  const calls = [];
  const r2 = notifyWatchdog({ findings: [stall], userId: 'ou_owner', send: fakeSend(calls) });
  assert.equal(r2.sent, true);
  assert.equal(calls.length, 1);
});

test('P2-1：dry-run 无真实送达 → 不返回 keys', () => {
  const calls = [];
  const r = notifyWatchdog({ findings: [stall], userId: 'ou_owner', dryRun: true, send: fakeSend(calls) });
  assert.equal(r.sent, false);
  assert.equal(r.reason, 'dry-run');
  assert.deepEqual(r.keys, []);
});

test('P2-1：缺收件人 → 不返回 keys（缺收件人路径同样保留待重试）', () => {
  const r = notifyWatchdog({ findings: [stall], send: fakeSend([]) });
  assert.equal(r.reason, 'recipient-missing');
  assert.deepEqual(r.keys, []);
});

// ---- P1-5：持久化幂等状态 ------------------------------------------------------

test('P1-5：statePath 持久化——发送成功才提交 keys，重启/重建会话不重发', () => {
  const statePath = freshStatePath();
  const calls = [];
  const r1 = notifyWatchdog({ findings: [stall], userId: 'ou_owner', statePath, send: fakeSend(calls) });
  assert.equal(r1.sent, true);
  assert.deepEqual(r1.keys, [watchdogKey(stall)]);
  assert.ok(existsSync(statePath), '状态文件已落盘');
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  assert.ok(state.active[watchdogKey(stall)]);
  assert.match(state.active[watchdogKey(stall)].base, /session_stall/);

  // 重启模拟：全新的内存状态（suppressKeys 空），持久层仍抑制
  const r2 = notifyWatchdog({ findings: [stall], userId: 'ou_owner', statePath, send: fakeSend(calls) });
  assert.equal(r2.sent, false);
  assert.equal(r2.reason, 'suppressed');
  assert.equal(calls.length, 1);
});

test('P1-5：状态文件缺失 → 空状态照常发送；损坏 → 重置重发（宁可重发不可吞报）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wd-notify-'));
  const missing = join(dir, 'no-such', 'state.json');
  const calls = [];
  const r1 = notifyWatchdog({ findings: [stall], userId: 'ou_owner', statePath: missing, send: fakeSend(calls) });
  assert.equal(r1.sent, true);

  const corrupted = freshStatePath();
  writeFileSync(corrupted, '{ not-json !!!');
  const calls2 = [];
  const r2 = notifyWatchdog({ findings: [stall], userId: 'ou_owner', statePath: corrupted, send: fakeSend(calls2) });
  assert.equal(r2.sent, true, '损坏状态重置为空 → 重发而不是吞报');
  assert.equal(r2.corrupted, true);
});

test('P1-5：发送失败 → 不提交状态（下一轮重试）；成功才落盘', () => {
  const statePath = freshStatePath();
  const r1 = notifyWatchdog({ findings: [stall], userId: 'ou_owner', statePath, send: () => ({ ok: false, error: 'down' }) });
  assert.equal(r1.sent, false);
  assert.deepEqual(r1.keys, []);
  assert.equal(r1.reason, 'send-failed');
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  assert.deepEqual(Object.keys(state.active), [], '失败不提交状态');

  const calls = [];
  const r2 = notifyWatchdog({ findings: [stall], userId: 'ou_owner', statePath, send: fakeSend(calls) });
  assert.equal(r2.sent, true, '失败后下一轮重试成功');
  assert.equal(calls.length, 1);
});

// ---- P2-2：故障指纹 / 恢复关闭 -------------------------------------------------

test('P2-2：同对象新故障（指纹变化）不被旧键吞；恢复后关闭旧 incident', () => {
  const statePath = freshStatePath();
  const stallA = { ...stall, fingerprint: '2026-11-28T02:00:11Z' };
  const calls = [];
  assert.equal(notifyWatchdog({ findings: [stallA], userId: 'ou_owner', statePath, send: fakeSend(calls) }).sent, true);

  // 同一会话恢复后再次停摆：新失败事件时间戳 = 新指纹 → 再次告警
  const stallB = { ...stall, fingerprint: '2026-11-28T09:30:00Z' };
  const r2 = notifyWatchdog({ findings: [stallB], userId: 'ou_owner', statePath, send: fakeSend(calls) });
  assert.equal(r2.sent, true, '新故障不得被旧键吞');
  assert.deepEqual(r2.keys, [suppressionKey(stallB)]);

  // 恢复：发现消失 → 旧 incident 移入 resolved
  notifyWatchdog({ findings: [], userId: 'ou_owner', statePath, send: fakeSend(calls) });
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  assert.deepEqual(Object.keys(state.active), []);
  assert.ok(state.resolved[suppressionKey(stallA)]);
  assert.ok(state.resolved[suppressionKey(stallB)]);

  // 恢复后同一会话再次停摆（新指纹）→ 再次告警
  const stallC = { ...stall, fingerprint: '2026-11-29T01:00:00Z' };
  const r3 = notifyWatchdog({ findings: [stallC], userId: 'ou_owner', statePath, send: fakeSend(calls) });
  assert.equal(r3.sent, true);
});

test('P2-2：同键同指纹（故障未变化）→ 持久层抑制不重发', () => {
  const statePath = freshStatePath();
  const stallA = { ...stall, fingerprint: 'fp-1' };
  const calls = [];
  assert.equal(notifyWatchdog({ findings: [stallA], userId: 'ou_owner', statePath, send: fakeSend(calls) }).sent, true);
  const r2 = notifyWatchdog({ findings: [stallA], userId: 'ou_owner', statePath, send: fakeSend(calls) });
  assert.equal(r2.sent, false);
  assert.equal(r2.reason, 'suppressed');
  assert.equal(calls.length, 1);
});

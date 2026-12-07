import assert from 'node:assert/strict';
import test from 'node:test';
import { createPrinterMonitorTracker, shouldPausePrinterMonitor } from '../src/printerMonitor.js';

// 実運用の定期チェックを模して、30秒刻みでオフラインを記録し続ける
function recordOfflineUntil(tracker, start, end) {
  let result;
  for (let now = start; now <= end; now += 30000) {
    result = tracker.record(['オフライン'], now);
  }
  return result;
}

test('3回連続で失敗した時だけ問題を通知する', () => {
  const tracker = createPrinterMonitorTracker(3);

  assert.deepEqual(tracker.record(['用紙切れ']), {
    type: 'none',
    consecutiveFailures: 1
  });
  assert.deepEqual(tracker.record(['用紙切れ']), {
    type: 'none',
    consecutiveFailures: 2
  });
  assert.deepEqual(tracker.record(['用紙切れ']), {
    type: 'problem',
    problems: ['用紙切れ'],
    consecutiveFailures: 3
  });
  assert.deepEqual(tracker.record(['用紙切れ']), {
    type: 'none',
    consecutiveFailures: 4
  });
});

test('オフライン単独は猶予時間続いた時だけ通知する', () => {
  const tracker = createPrinterMonitorTracker({ failureThreshold: 3, offlineGraceMs: 600000 });
  const start = 1000000;

  assert.equal(recordOfflineUntil(tracker, start, start + 570000).type, 'none');
  assert.equal(tracker.record(['オフライン'], start + 599999).type, 'none');
  const notified = tracker.record(['オフライン'], start + 600000);
  assert.equal(notified.type, 'problem');
  assert.deepEqual(notified.problems, ['オフライン']);
  assert.equal(tracker.record(['オフライン'], start + 605000).type, 'none');
  assert.equal(tracker.record([], start + 610000).type, 'recovered');
});

test('猶予内に復旧したオフラインは通知も復旧通知もしない', () => {
  const tracker = createPrinterMonitorTracker({ failureThreshold: 3, offlineGraceMs: 600000 });
  const start = 1000000;

  recordOfflineUntil(tracker, start, start + 60000);
  assert.deepEqual(tracker.record([], start + 65000), {
    type: 'none',
    consecutiveFailures: 0
  });

  // 復旧を挟んだら猶予の計測は最初からになる
  const restart = start + 70000;
  assert.equal(recordOfflineUntil(tracker, restart, restart + 570000).type, 'none');
  assert.equal(tracker.record(['オフライン'], restart + 599999).type, 'none');
  assert.equal(tracker.record(['オフライン'], restart + 600000).type, 'problem');
});

test('オフラインと他の問題が同時なら連続検出回数で通知する', () => {
  const tracker = createPrinterMonitorTracker({ failureThreshold: 3, offlineGraceMs: 600000 });
  const start = 1000000;

  assert.equal(tracker.record(['オフライン', '用紙切れ'], start).type, 'none');
  assert.equal(tracker.record(['オフライン', '用紙切れ'], start + 5000).type, 'none');
  assert.equal(tracker.record(['オフライン', '用紙切れ'], start + 10000).type, 'problem');
});

test('成功を挟むと連続失敗回数をリセットする', () => {
  const tracker = createPrinterMonitorTracker(3);

  tracker.record(['用紙切れ']);
  tracker.record(['用紙切れ']);
  assert.deepEqual(tracker.record([]), {
    type: 'none',
    consecutiveFailures: 0
  });
  assert.deepEqual(tracker.record(['用紙切れ']), {
    type: 'none',
    consecutiveFailures: 1
  });
});

test('問題通知後に正常へ戻った時だけ復旧を通知する', () => {
  const tracker = createPrinterMonitorTracker(3);

  tracker.record(['用紙切れ']);
  tracker.record(['用紙切れ']);
  tracker.record(['用紙切れ']);
  assert.deepEqual(tracker.record([]), {
    type: 'recovered',
    consecutiveFailures: 0
  });
  assert.deepEqual(tracker.record([]), {
    type: 'none',
    consecutiveFailures: 0
  });
});

test('オフライン単独の検出は用紙切れ等の連続検出回数に数えない', () => {
  const tracker = createPrinterMonitorTracker({ failureThreshold: 3, offlineGraceMs: 600000 });
  const start = 1000000;

  tracker.record(['オフライン'], start);
  tracker.record(['オフライン'], start + 5000);
  assert.equal(tracker.record(['用紙切れ'], start + 10000).type, 'none');
  assert.equal(tracker.record(['用紙切れ'], start + 15000).type, 'none');
  assert.equal(tracker.record(['用紙切れ'], start + 20000).type, 'problem');
});

test('監視の中断をまたいだオフラインは継続とみなさない', () => {
  const tracker = createPrinterMonitorTracker({
    failureThreshold: 3,
    offlineGraceMs: 600000,
    maxCheckGapMs: 60000
  });
  const start = 1000000;

  tracker.record(['オフライン'], start);
  // 12分監視が止まった後の再開時は、別の一時切断として猶予を計り直す
  const restart = start + 720000;
  assert.equal(recordOfflineUntil(tracker, restart, restart + 570000).type, 'none');
  assert.equal(tracker.record(['オフライン'], restart + 599999).type, 'none');
  assert.equal(tracker.record(['オフライン'], restart + 600000).type, 'problem');
});

test('用紙切れが解消しても同じオフラインを再通知しない', () => {
  const tracker = createPrinterMonitorTracker({ failureThreshold: 3, offlineGraceMs: 600000 });
  const start = 1000000;

  assert.equal(recordOfflineUntil(tracker, start, start + 600000).type, 'problem');
  tracker.record(['オフライン', '用紙切れ'], start + 605000);
  tracker.record(['オフライン', '用紙切れ'], start + 610000);
  assert.equal(tracker.record(['オフライン', '用紙切れ'], start + 615000).type, 'problem');
  assert.equal(recordOfflineUntil(tracker, start + 620000, start + 1220000).type, 'none');
  assert.equal(tracker.record([], start + 1225000).type, 'recovered');
});

test('印刷中と印刷完了後5秒はhealth checkを止める', () => {
  assert.equal(shouldPausePrinterMonitor({
    queuedPrintCount: 1,
    pausedUntil: 0,
    now: 10000
  }), true);
  assert.equal(shouldPausePrinterMonitor({
    queuedPrintCount: 0,
    pausedUntil: 15000,
    now: 14999
  }), true);
  assert.equal(shouldPausePrinterMonitor({
    queuedPrintCount: 0,
    pausedUntil: 15000,
    now: 15000
  }), false);
});

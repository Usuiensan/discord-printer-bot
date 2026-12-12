const OFFLINE_PROBLEM = 'オフライン';
// 状態取得失敗（応答なし）も、単独ならオフラインと同じ猶予判定にする
const OFFLINE_LIKE_PROBLEMS = new Set([OFFLINE_PROBLEM, '状態不明']);

// Wi-Fi接続では一時的な切断・再接続で「オフライン」が数時間おきに
// 短時間だけ出ることがあるため、オフライン単独の場合は連続検出回数では
// なく継続時間で通知を判定し、既定で10分続いたときだけ通知する。
// 用紙切れ・カバーオープン等の物理的な問題は従来どおり連続検出回数で通知する。
export const DEFAULT_OFFLINE_GRACE_MS = 600000;

export function createPrinterMonitorTracker(options = {}) {
  const opts = typeof options === 'number' ? { failureThreshold: options } : options;
  const threshold = Math.max(1, Number.parseInt(opts.failureThreshold, 10) || 3);
  const parsedGraceMs = Number.parseInt(opts.offlineGraceMs, 10);
  const offlineGraceMs = Number.isFinite(parsedGraceMs)
    ? Math.max(0, parsedGraceMs)
    : DEFAULT_OFFLINE_GRACE_MS;
  const parsedMaxCheckGapMs = Number.parseInt(opts.maxCheckGapMs, 10);
  const maxCheckGapMs = Number.isFinite(parsedMaxCheckGapMs) && parsedMaxCheckGapMs > 0
    ? parsedMaxCheckGapMs
    : 60000;
  let consecutiveFailures = 0;
  // オフライン単独の検出は、用紙切れ等の連続検出回数には数えない
  let thresholdFailures = 0;
  let notifiedProblemKey = '';
  let offlineSince = null;
  let offlineNotified = false;
  let lastRecordAt = null;

  return {
    record(hardProblems, now = Date.now()) {
      const problems = Array.from(new Set(hardProblems)).sort();
      const problemKey = problems.join('|');

      // 印刷中・/eject 等で監視が止まっていた間は状態が分からないため、
      // 中断をまたいだ検出を「継続」とみなさず計測をやり直す
      if (lastRecordAt !== null && now - lastRecordAt > maxCheckGapMs) {
        consecutiveFailures = 0;
        thresholdFailures = 0;
        offlineSince = null;
      }
      lastRecordAt = now;

      if (problems.length === 0) {
        consecutiveFailures = 0;
        thresholdFailures = 0;
        offlineSince = null;
        offlineNotified = false;
        if (!notifiedProblemKey) {
          return { type: 'none', consecutiveFailures };
        }

        notifiedProblemKey = '';
        return { type: 'recovered', consecutiveFailures };
      }

      consecutiveFailures += 1;
      const offlineOnly = problems.length === 1 && OFFLINE_LIKE_PROBLEMS.has(problems[0]);
      if (!problems.some((problem) => OFFLINE_LIKE_PROBLEMS.has(problem))) {
        offlineSince = null;
        offlineNotified = false;
      }

      if (offlineOnly) {
        thresholdFailures = 0;
        if (offlineSince === null) offlineSince = now;
        if (now - offlineSince < offlineGraceMs || offlineNotified) {
          return { type: 'none', consecutiveFailures };
        }
      } else {
        thresholdFailures += 1;
        if (thresholdFailures < threshold || problemKey === notifiedProblemKey) {
          return { type: 'none', consecutiveFailures };
        }
      }

      notifiedProblemKey = problemKey;
      if (problems.some((problem) => OFFLINE_LIKE_PROBLEMS.has(problem))) offlineNotified = true;
      return {
        type: 'problem',
        problems,
        consecutiveFailures
      };
    },

    get consecutiveFailures() {
      return consecutiveFailures;
    }
  };
}

export function shouldPausePrinterMonitor({
  queuedPrintCount,
  pausedUntil,
  now = Date.now()
}) {
  return queuedPrintCount > 0 || now < pausedUntil;
}

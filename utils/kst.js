/**
 * 한국 시각(KST) 날짜 유틸 (v57)
 *
 * 서버는 Railway(UTC)에서 돌고 사용자는 전부 한국에 있다. 그래서
 * "오늘" 을 서버 시각으로 구하면 **한국 시간 00:00~09:00 사이에
 * 하루가 어긋난다** — UTC 로는 아직 어제이기 때문이다.
 *
 * 급여 계산(`payroll.js`)은 이미 `AT TIME ZONE 'Asia/Seoul'` 로
 * KST 를 쓰는데, 출퇴근을 **만드는** 쪽만 UTC 였다. 둘이 어긋나면
 * 임금이 틀어진다.
 *
 * ⚠️ `toLocaleString('en-US', { timeZone: 'Asia/Seoul' })` 로 문자열을
 *    만들어 다시 파싱하지 말 것 — 앱(Hermes)에서 Invalid Date 가 됐던
 *    그 방식이다(v32). UTC 에 9시간을 더해 날짜 숫자만 꺼낸다.
 */

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

/** KST 기준 오늘 "YYYY-MM-DD" */
function kstToday() {
  return new Date(Date.now() + KST_OFFSET_MS).toISOString().substring(0, 10);
}

module.exports = { kstToday, KST_OFFSET_MS };

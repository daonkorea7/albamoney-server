/**
 * 세금(원천징수) 계산 — 서버에서 **여기서만** 한다 (v76)
 *
 * 🔴 전에는 같은 식이 라우트 7곳에 따로 적혀 있었고, 그중
 *    `attendance.js` 만 `Math.floor` 였다. 앱도 네 화면이 제각각
 *    `Math.floor` · `Math.round` · `* 0.967` 을 썼다.
 *
 *    54,180원이면 floor 는 1,787원, round 는 1,788원이다. 실제로
 *    **알바생 홈에는 -1,788원 / 출퇴근 화면에는 -1,787원**이 떴다.
 *    같은 달 같은 알바처인데 화면마다 금액이 다르면, 사용자는 어느
 *    쪽이 맞는지 알 수 없다.
 *
 *    급여명세서(payroll.js)가 쓰던 `Math.round` 를 기준으로 삼았다.
 *    명세서는 법적 서류이고 그 숫자가 실제로 지급되는 금액이다.
 *
 * ⚠️ 세금 계산을 새로 적지 말고 여기를 쓸 것. 앱에도 같은 규칙이
 *    `mobile/utils/tax.ts` 에 있다 — 둘을 함께 고쳐야 한다.
 */

/** 사업소득 원천징수세율 3.3% = 소득세 3.0% + 지방소득세 0.3% */
const TAX_RATE = 0.033;

/** 총 지급액에서 뗄 세금 */
function calcTax(gross) {
  const g = Number(gross) || 0;
  if (g <= 0) return 0;
  return Math.round(g * TAX_RATE);
}

/** 세금을 뺀 실수령액 */
function calcNet(gross) {
  const g = Number(gross) || 0;
  return g - calcTax(g);
}

module.exports = { TAX_RATE, calcTax, calcNet };

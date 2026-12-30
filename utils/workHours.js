// =========================================================
// 급여에 쓰이는 SQL 조각을 한 곳에 모은다 (v81)
//
// v76(세금)·v77(billable)·v78(휴게)·v80(today_hours) 에서 같은 계산을
// 네 번 흩어 적었다가 네 번 다 "한쪽만 맞는" 상태에 물렸다. 문구는
// 진작 한 곳에 모아 왔는데(TIPS·GUIDE·helpContent·legalContent)
// 계산은 안 그랬다. 금액이 갈리면 신뢰를 잃는다.
//
// ⚠️ 쿼리에서 attendance_logs 는 `al`, staff_contracts 는 `sc` 로
//    별칭을 붙여야 이 조각들이 그대로 들어간다.
// =========================================================

// 급여에 반영되는 근무시간(시간 단위)
//  - 실제 시각이 아니라 billable 을 쓴다 (사장님이 인정해 준 시간, v77)
//  - 휴게시간은 뺀다 (v78)
const PAID_HOURS = `
  ((EXTRACT(EPOCH FROM (
    COALESCE(al.billable_clock_out, al.clock_out)
    - COALESCE(al.billable_clock_in, al.clock_in)
  )) / 3600) - COALESCE(al.break_minutes, 0) / 60.0)
`;

// 그 기록에 적용되는 시급 (v81)
//
// 기록을 만들 때 그때의 시급을 attendance_logs 에 박아 둔다. 계약의
// 현재 시급(sc.hourly_wage)만 보면, 사장님이 시급을 올리는 순간
// **지난달 근무까지 새 시급으로 다시 계산되고** 이미 보낸
// 급여명세서와 어긋난다. 10월에 10,320원으로 일한 것은 10,320원이다.
//
// 옛 기록은 al.hourly_wage 가 NULL 이라 지금까지처럼 계약 시급을 쓴다.
const LOG_WAGE = `COALESCE(al.hourly_wage, sc.hourly_wage)`;

// 기록 하나의 급여 (음수는 0 — v75 에서 입구를 막았지만 합산에서
// 음수 한 건이 남의 급여까지 깎으면 안 되므로 여기서도 가린다)
const PAID_AMOUNT = `(GREATEST(0, ${PAID_HOURS}) * ${LOG_WAGE})`;

// 기간 합계
const SUM_PAID_HOURS = `COALESCE(SUM(${PAID_HOURS}), 0)`;
const SUM_PAID_AMOUNT = `COALESCE(SUM(${PAID_AMOUNT}), 0)`;

module.exports = { PAID_HOURS, LOG_WAGE, PAID_AMOUNT, SUM_PAID_HOURS, SUM_PAID_AMOUNT };

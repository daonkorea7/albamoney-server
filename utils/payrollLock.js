// 급여명세서가 나간 달의 근무 기록은 바꿀 수 없다.
//
// 보낸 명세서의 금액과 앱이 보여주는 금액이 어긋나면 그대로 임금
// 다툼이 된다. v36 에서 **삭제**만 막았는데, 같은 날짜로 save-day 를
// 다시 보내면 덮어쓰기가 되므로 **삭제 금지를 우회해 근무시간을
// 바꿀 수 있었다** (10:00~15:00 을 10:00~10:01 로). 승인도 마찬가지로
// 금액을 늘린다. 셋이 같은 검사를 쓴다 (v60)
//
// 막힌 길이 아니다 — 고쳐 보내려면 사장님이 명세서를 회수하면 된다 (v42)

async function isPayslipSent(db, contract_id, year, month) {
  const q = await db.query(
    `SELECT 1 FROM payroll_summaries
      WHERE contract_id = $1 AND year = $2 AND month = $3 AND sent_at IS NOT NULL`,
    [contract_id, year, month]
  );
  return q.rows.length > 0;
}

// verb: '지울' | '바꿀' | '승인할'
function payslipSentMessage(month, verb) {
  return `${month}월 급여명세서가 이미 나가서 ${verb} 수 없어요. 고치려면 사장님이 명세서를 먼저 회수해 주세요.`;
}

module.exports = { isPayslipSent, payslipSentMessage };

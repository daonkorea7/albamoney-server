const express = require('express');
const router = express.Router();
const { mustBeMe, mustOwnBusiness } = require('../utils/ownership');
const db = require('../db');

// =========================================================
// 원천징수 신고
//
// ⚠️ 앱은 홈택스에 대신 신고하지 못한다.
//    홈택스에는 원천징수이행상황신고서를 넣는 공개 API 가 없고,
//    공동인증서가 있어야 한다. 그래서 이 라우트가 하는 일은
//    "얼마를 언제까지 신고해야 하는지 알려 주고,
//     사장님이 직접 신고한 뒤 그걸 기록해 두는 것" 까지다.
//
//    전에는 앱이 "신고가 완료되었습니다" 라고만 띄우고 아무 일도
//    안 했다. 사장님이 신고를 마쳤다고 믿고 넘어가면 기한을 놓쳐
//    가산세를 문다. 그래서 고친 것이다.
// =========================================================

/** 지급월의 다음 달 10일이 신고·납부 기한 */
function dueDate(year, month) {
  const y = month === 12 ? year + 1 : year;
  const m = month === 12 ? 1 : month + 1;
  return `${y}-${String(m).padStart(2, '0')}-10`;
}

// ---------------------------------------------------------
// 사업자: 월별 원천징수 현황
//   GET /api/tax/owner/:business_id
//
//   금액은 "발송한 급여명세서"(sent_at 있는 것) 기준이다.
//   앱 밖에서 따로 준 급여는 앱이 알 수 없다 — 화면에도 그렇게 적는다.
// ---------------------------------------------------------
router.get('/owner/:business_id', mustOwnBusiness(), async (req, res) => {
  try {
    const { business_id } = req.params;

    const result = await db.query(`
      SELECT
        ps.year,
        ps.month,
        SUM(ps.gross_pay)::int              AS gross_pay,
        SUM(ps.tax_amount)::int             AS total_tax,
        COUNT(DISTINCT sc.user_id)::int     AS worker_count,
        tr.hometax_status,
        tr.reported_at
      FROM payroll_summaries ps
      JOIN staff_contracts sc ON ps.contract_id = sc.id
      JOIN workplaces w       ON sc.workplace_id = w.id
      LEFT JOIN tax_reports tr
             ON tr.business_id = w.business_id
            AND tr.year  = ps.year
            AND tr.month = ps.month
      WHERE w.business_id = $1
        AND ps.sent_at IS NOT NULL
      GROUP BY ps.year, ps.month, tr.hometax_status, tr.reported_at
      ORDER BY ps.year DESC, ps.month DESC
    `, [business_id]);

    const months = result.rows.map((r) => ({
      year: r.year,
      month: r.month,
      gross_pay: r.gross_pay || 0,
      total_tax: r.total_tax || 0,
      worker_count: r.worker_count || 0,
      due_date: dueDate(r.year, r.month),
      reported: r.hometax_status === 'reported',
      reported_at: r.reported_at,
    }));

    res.json({ success: true, months });
  } catch (err) {
    console.error('tax owner error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ---------------------------------------------------------
// 사업자: "홈택스에서 신고를 마쳤다" 고 기록
//   POST /api/tax/report   { business_id, year, month }
//
//   앱이 신고한 게 아니라 사장님이 신고했다고 표시하는 것이다.
// ---------------------------------------------------------
router.post('/report', mustOwnBusiness(), async (req, res) => {
  try {
    const business_id = Number(req.body.business_id);
    const year = Number(req.body.year);
    const month = Number(req.body.month);

    if (!Number.isInteger(year) || year < 2000 || year > 2200 ||
        !Number.isInteger(month) || month < 1 || month > 12) {
      return res.status(400).json({ success: false, error: '신고할 연월이 올바르지 않아요.' });
    }

    // 그 달에 실제로 발송한 명세서가 있어야 신고할 게 있다
    const sumQ = await db.query(`
      SELECT COALESCE(SUM(ps.tax_amount), 0)::int AS total_tax
      FROM payroll_summaries ps
      JOIN staff_contracts sc ON ps.contract_id = sc.id
      JOIN workplaces w       ON sc.workplace_id = w.id
      WHERE w.business_id = $1 AND ps.year = $2 AND ps.month = $3
        AND ps.sent_at IS NOT NULL
    `, [business_id, year, month]);
    const total_tax = sumQ.rows[0].total_tax;

    // tax_reports 에 UNIQUE 제약이 없어서 ON CONFLICT 를 못 쓴다.
    // 있으면 갱신, 없으면 넣는다.
    const existing = await db.query(
      'SELECT id FROM tax_reports WHERE business_id=$1 AND year=$2 AND month=$3',
      [business_id, year, month]
    );

    if (existing.rowCount > 0) {
      await db.query(
        `UPDATE tax_reports
            SET total_tax = $1, hometax_status = 'reported', reported_at = NOW()
          WHERE id = $2`,
        [total_tax, existing.rows[0].id]
      );
    } else {
      await db.query(
        `INSERT INTO tax_reports (business_id, year, month, total_tax, hometax_status, reported_at)
         VALUES ($1, $2, $3, $4, 'reported', NOW())`,
        [business_id, year, month, total_tax]
      );
    }

    res.json({ success: true, total_tax });
  } catch (err) {
    console.error('tax report error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ---------------------------------------------------------
// 사업자: 신고 표시 되돌리기 (잘못 눌렀을 때)
//   DELETE /api/tax/report/:business_id/:year/:month
// ---------------------------------------------------------
router.delete('/report/:business_id/:year/:month', mustOwnBusiness(), async (req, res) => {
  try {
    const { business_id, year, month } = req.params;
    await db.query(
      `UPDATE tax_reports
          SET hometax_status = 'pending', reported_at = NULL
        WHERE business_id=$1 AND year=$2 AND month=$3`,
      [business_id, year, month]
    );
    res.json({ success: true });
  } catch (err) {
    console.error('tax unreport error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ---------------------------------------------------------
// 알바생: 내 일한 곳들의 신고 현황
//   GET /api/tax/worker/:user_id
//
//   사장님이 앱에서 "신고했다" 고 표시한 것만 보인다.
//   홈택스 실제 기록이 아니다 — 화면에도 그렇게 적는다.
// ---------------------------------------------------------
router.get('/worker/:user_id', mustBeMe(), async (req, res) => {
  try {
    const { user_id } = req.params;

    const result = await db.query(`
      SELECT
        ps.year,
        ps.month,
        ps.tax_amount,
        COALESCE(w.name, sc.workplace_name) AS workplace_name,
        tr.hometax_status,
        tr.reported_at
      FROM payroll_summaries ps
      JOIN staff_contracts sc ON ps.contract_id = sc.id
      JOIN workplaces w       ON sc.workplace_id = w.id
      LEFT JOIN tax_reports tr
             ON tr.business_id = w.business_id
            AND tr.year  = ps.year
            AND tr.month = ps.month
      WHERE sc.user_id = $1
        AND ps.sent_at IS NOT NULL
      ORDER BY ps.year DESC, ps.month DESC
    `, [user_id]);

    const reports = result.rows.map((r) => ({
      workplace_name: r.workplace_name || '일하는 곳',
      year: r.year,
      month: r.month,
      tax: r.tax_amount || 0,
      due_date: dueDate(r.year, r.month),
      reported: r.hometax_status === 'reported',
      reported_at: r.reported_at,
    }));

    res.json({ success: true, reports });
  } catch (err) {
    console.error('tax worker error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;

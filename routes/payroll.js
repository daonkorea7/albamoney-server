const express = require('express');
const router = express.Router();
const { mustBeMe, mustOwnBusiness, mustTouchContract } = require('../utils/ownership');
const db = require('../db');
const { sendPushToUser } = require('../utils/push');

// =========================================================
// 공통: 한 계약(contract)의 해당 월 인정시간(billable, 없으면 실제) 합계
//  → 급여관리(/api/staff/payroll), 대시보드와 동일한 계산식
// =========================================================
async function getMonthlyHours(contract_id, year, month) {
  const q = await db.query(`
    SELECT COALESCE(SUM(
      EXTRACT(EPOCH FROM (
        COALESCE(al.billable_clock_out, al.clock_out)
        - COALESCE(al.billable_clock_in, al.clock_in)
      )) / 3600
    ), 0) AS hours
    FROM attendance_logs al
    WHERE al.contract_id = $1
      AND al.status = 'approved'
      AND al.clock_out IS NOT NULL
      AND EXTRACT(YEAR FROM (al.clock_in AT TIME ZONE 'Asia/Seoul')) = $2
      AND EXTRACT(MONTH FROM (al.clock_in AT TIME ZONE 'Asia/Seoul')) = $3
  `, [contract_id, year, month]);
  return Math.max(0, parseFloat(q.rows[0].hours) || 0);
}

function calcPay(hours, hourly_wage) {
  const wage = parseInt(hourly_wage, 10) || 0;
  const gross = Math.round(hours * wage);
  const tax = Math.round(gross * 0.033);
  return {
    wage,
    hours: Math.round(hours * 10) / 10,
    total_minutes: Math.round(hours * 60),
    gross,
    tax,
    net: gross - tax,
  };
}

// =========================================================
// (기존) 월별 급여 계산 및 저장 - 레거시
// =========================================================
router.post('/calculate', mustTouchContract(), async (req, res) => {
  const { contract_id, year, month, hourly_wage } = req.body;
  try {
    const logs = await db.query(`
      SELECT clock_in, clock_out FROM attendance_logs
      WHERE contract_id = $1
        AND status = 'approved'
        AND EXTRACT(YEAR FROM clock_in) = $2
        AND EXTRACT(MONTH FROM clock_in) = $3
        AND clock_out IS NOT NULL
    `, [contract_id, year, month]);

    let totalMinutes = 0;
    logs.rows.forEach(log => {
      const diff = new Date(log.clock_out) - new Date(log.clock_in);
      totalMinutes += Math.floor(diff / 60000);
    });

    const grossPay = Math.floor((totalMinutes / 60) * hourly_wage);
    const taxAmount = Math.floor(grossPay * 0.033);
    const netPay = grossPay - taxAmount;

    const result = await db.query(`
      INSERT INTO payroll_summaries (contract_id, year, month, total_minutes, gross_pay, tax_amount, net_pay)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT (contract_id, year, month) DO UPDATE
        SET total_minutes=$4, gross_pay=$5, tax_amount=$6, net_pay=$7
      RETURNING *
    `, [contract_id, year, month, totalMinutes, grossPay, taxAmount, netPay]);

    res.json({ success: true, payroll: result.rows[0] });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// (기존) 급여 조회
router.get('/:contract_id/:year/:month', mustTouchContract(), async (req, res) => {
  const { contract_id, year, month } = req.params;
  try {
    const result = await db.query(
      'SELECT * FROM payroll_summaries WHERE contract_id=$1 AND year=$2 AND month=$3',
      [contract_id, year, month]
    );
    res.json({ success: true, payroll: result.rows[0] });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// =========================================================
// 🆕 [v15] 사업자 명세서 목록 (발송여부 포함)
//   GET /api/payroll/owner-list/:business_id?year=&month=
//   - 급여관리와 동일 계산(인정시간 × 시급, round)
//   - 각 알바생의 sent_at으로 발송여부 표시
// =========================================================
router.get('/owner-list/:business_id', mustOwnBusiness(), async (req, res) => {
  try {
    const { business_id } = req.params;
    const y = parseInt(req.query.year, 10) || new Date().getFullYear();
    const m = parseInt(req.query.month, 10) || (new Date().getMonth() + 1);

    const result = await db.query(`
      SELECT
        sc.id AS contract_id,
        u.name AS worker_name,
        sc.hourly_wage,
        COALESCE(SUM(
          EXTRACT(EPOCH FROM (
            COALESCE(al.billable_clock_out, al.clock_out)
            - COALESCE(al.billable_clock_in, al.clock_in)
          )) / 3600
        ), 0) AS hours,
        MAX(ps.sent_at) AS sent_at
      FROM staff_contracts sc
      JOIN workplaces w ON sc.workplace_id = w.id
      JOIN users u ON sc.user_id = u.id
      LEFT JOIN attendance_logs al
        ON al.contract_id = sc.id
        AND al.status = 'approved'
        AND al.clock_out IS NOT NULL
        AND EXTRACT(YEAR FROM (al.clock_in AT TIME ZONE 'Asia/Seoul')) = $2
        AND EXTRACT(MONTH FROM (al.clock_in AT TIME ZONE 'Asia/Seoul')) = $3
      LEFT JOIN payroll_summaries ps
        ON ps.contract_id = sc.id AND ps.year = $2 AND ps.month = $3
      WHERE w.business_id = $1 AND sc.status = 'active'
      GROUP BY sc.id, u.name, sc.hourly_wage
      ORDER BY u.name ASC
    `, [business_id, y, m]);

    let grossSum = 0;
    let taxSum = 0;
    let sentCount = 0;

    const staff = result.rows.map((r) => {
      const hours = Math.max(0, parseFloat(r.hours) || 0);
      const p = calcPay(hours, r.hourly_wage);
      grossSum += p.gross;
      taxSum += p.tax;
      const sent = !!r.sent_at;
      if (sent) sentCount++;
      return {
        contract_id: r.contract_id,
        worker_name: r.worker_name,
        hourly_wage: p.wage,
        hours: p.hours,
        gross: p.gross,
        net: p.net,
        sent,
        sent_at: r.sent_at,
      };
    });

    res.json({
      success: true,
      year: y,
      month: m,
      summary: {
        staff_count: staff.length,
        gross_total: grossSum,
        tax_total: taxSum,
        sent_count: sentCount,
      },
      staff,
    });
  } catch (err) {
    console.error('owner-list error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// =========================================================
// 🆕 [v15] 명세서 발송
//   POST /api/payroll/send  body: { business_id, year, month, contract_ids:[] }
//   - 각 계약 급여 계산(급여관리와 동일) → payroll_summaries 저장 + sent_at = now()
//   - 알바생에게 푸시(best-effort; 실패해도 발송은 성공 처리)
// =========================================================
router.post('/send', mustOwnBusiness(), async (req, res) => {
  const { business_id, year, month, contract_ids } = req.body;
  if (!Array.isArray(contract_ids) || contract_ids.length === 0) {
    return res.status(400).json({ success: false, error: '발송 대상이 없습니다' });
  }
  // 연월 검증 (v32 tax.js 와 같은 기준). 전에는 아무 값이나 받아
  // 엉뚱한 연월에 명세서가 만들어질 수 있었다
  if (!Number.isInteger(year) || year < 2000 || year > 2200 ||
      !Number.isInteger(month) || month < 1 || month > 12) {
    return res.status(400).json({ success: false, message: '발송할 연월이 올바르지 않아요.' });
  }
  try {
    let sent_count = 0;
    let skipped_zero = 0;   // 급여가 0원이라 보내지 않은 사람
    let skipped_other = 0;  // 내 사업장 알바생이 아니라 건너뛴 것

    for (const cid of contract_ids) {
      // 소유권 확인 + 알바생/사업장 정보
      const info = await db.query(`
        SELECT sc.id, sc.user_id, sc.hourly_wage, w.name AS workplace_name
        FROM staff_contracts sc
        JOIN workplaces w ON sc.workplace_id = w.id
        WHERE sc.id = $1 AND w.business_id = $2
      `, [cid, business_id]);
      if (info.rows.length === 0) { skipped_other++; continue; } // 내 사업장 알바생 아님

      const { user_id, hourly_wage, workplace_name } = info.rows[0];

      const hours = await getMonthlyHours(cid, year, month);
      const p = calcPay(hours, hourly_wage);

      // 0원 명세서는 보내지 않는다. 급여명세서는 임금을 지급할 때 주는
      // 것이라 0원이면 의미가 없고, 한 번 보내면 그 달 출퇴근 기록이
      // 잠겨(v36) 기록을 고칠 수도 없게 된다
      if (p.gross <= 0) { skipped_zero++; continue; }

      await db.query(`
        INSERT INTO payroll_summaries
          (contract_id, year, month, total_minutes, gross_pay, tax_amount, net_pay, sent_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, now())
        ON CONFLICT (contract_id, year, month) DO UPDATE
          SET total_minutes = $4, gross_pay = $5, tax_amount = $6, net_pay = $7, sent_at = now()
      `, [cid, year, month, p.total_minutes, p.gross, p.tax, p.net]);

      sent_count++;

      // 푸시 (실패해도 무시)
      try {
        await sendPushToUser(db, user_id, {
          title: `📨 ${month}월 급여명세서가 도착했어요`,
          body: `${workplace_name} · 실수령 ${p.net.toLocaleString('ko-KR')}원`,
          data: {
            type: 'payslip',
            contract_id: cid,
            year,
            month,
            screen: 'worker/payslip',
          },
        });
      } catch (e) {
        console.warn('payslip push 실패:', e.message);
      }
    }

    // 건너뛴 사람을 알려준다. 전에는 sent_count 만 돌려줘서, 사장님은
    // "3명 골랐는데 왜 1명만 갔지" 를 알 길이 없었다
    res.json({ success: true, sent_count, skipped_zero, skipped_other });
  } catch (err) {
    console.error('payslip send error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// =========================================================
// 🆕 [v15] 알바생: 받은 명세서 목록
//   GET /api/payroll/worker-list/:user_id
//   - sent_at 있는 것만 (실제 발송된 명세서)
// =========================================================
router.get('/worker-list/:user_id', mustBeMe(), async (req, res) => {
  try {
    const { user_id } = req.params;
    const result = await db.query(`
      SELECT
        ps.contract_id, ps.year, ps.month,
        ps.total_minutes, ps.gross_pay, ps.tax_amount, ps.net_pay, ps.sent_at,
        COALESCE(w.name, sc.workplace_name) AS workplace_name
      FROM payroll_summaries ps
      JOIN staff_contracts sc ON ps.contract_id = sc.id
      LEFT JOIN workplaces w ON sc.workplace_id = w.id
      WHERE sc.user_id = $1 AND ps.sent_at IS NOT NULL
      ORDER BY ps.year DESC, ps.month DESC, ps.sent_at DESC
    `, [user_id]);

    const payslips = result.rows.map((r) => ({
      contract_id: r.contract_id,
      workplace_name: r.workplace_name || '알바처',
      year: r.year,
      month: r.month,
      hours: Math.round((r.total_minutes / 60) * 10) / 10,
      gross: r.gross_pay,
      tax: r.tax_amount,
      net: r.net_pay,
      sent_at: r.sent_at,
    }));

    res.json({ success: true, payslips });
  } catch (err) {
    console.error('worker-list error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// =========================================================
// 🆕 [v15] 알바생: 명세서 1장 상세 (+ 근무기록)
//   GET /api/payroll/worker-detail/:contract_id/:year/:month
// =========================================================
router.get('/worker-detail/:contract_id/:year/:month', mustTouchContract(), async (req, res) => {
  try {
    const { contract_id, year, month } = req.params;

    const sumQ = await db.query(`
      SELECT
        ps.contract_id, ps.year, ps.month,
        ps.total_minutes, ps.gross_pay, ps.tax_amount, ps.net_pay, ps.sent_at,
        sc.hourly_wage,
        COALESCE(w.name, sc.workplace_name) AS workplace_name
      FROM payroll_summaries ps
      JOIN staff_contracts sc ON ps.contract_id = sc.id
      LEFT JOIN workplaces w ON sc.workplace_id = w.id
      WHERE ps.contract_id = $1 AND ps.year = $2 AND ps.month = $3
    `, [contract_id, year, month]);

    if (sumQ.rows.length === 0) {
      return res.status(404).json({ success: false, error: '명세서를 찾을 수 없습니다' });
    }
    const s = sumQ.rows[0];

    // 근무기록 (인정시간 기준 - 급여와 일치)
    const logsQ = await db.query(`
      SELECT
        al.clock_in,
        al.clock_out,
        al.billable_clock_in,
        al.billable_clock_out,
        EXTRACT(EPOCH FROM (
          COALESCE(al.billable_clock_out, al.clock_out)
          - COALESCE(al.billable_clock_in, al.clock_in)
        )) / 3600 AS hours
      FROM attendance_logs al
      WHERE al.contract_id = $1
        AND al.status = 'approved'
        AND al.clock_out IS NOT NULL
        AND EXTRACT(YEAR FROM (al.clock_in AT TIME ZONE 'Asia/Seoul')) = $2
        AND EXTRACT(MONTH FROM (al.clock_in AT TIME ZONE 'Asia/Seoul')) = $3
      ORDER BY al.clock_in DESC
    `, [contract_id, year, month]);

    const wage = parseInt(s.hourly_wage, 10) || 0;
    const logs = logsQ.rows.map((r) => {
      const hours = Math.max(0, parseFloat(r.hours) || 0);
      return {
        clock_in: r.billable_clock_in || r.clock_in,
        clock_out: r.billable_clock_out || r.clock_out,
        hours: Math.round(hours * 100) / 100,
        pay: Math.round(hours * wage),
      };
    });

    res.json({
      success: true,
      payslip: {
        contract_id: s.contract_id,
        workplace_name: s.workplace_name || '알바처',
        year: s.year,
        month: s.month,
        hourly_wage: wage,
        hours: Math.round((s.total_minutes / 60) * 10) / 10,
        work_days: logs.length,
        gross: s.gross_pay,
        tax: s.tax_amount,
        net: s.net_pay,
        sent_at: s.sent_at,
      },
      logs,
    });
  } catch (err) {
    console.error('worker-detail error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// =========================================================
// [사업자] 잘못 보낸 급여명세서 회수
//   DELETE /api/payroll/send/:business_id/:contract_id/:year/:month
//
// 전에는 한 번 보내면 되돌릴 방법이 아예 없었다. 게다가 v36 보호 때문에
// 그 달 출퇴근 기록까지 잠겨, 기록을 고쳐 다시 보낼 수도 없었다.
//
// 행을 지우지 않고 sent_at 만 비운다.
//  - 알바생 목록은 sent_at IS NOT NULL 만 보므로 명세서가 사라진다
//  - v36 의 출퇴근 기록 잠금도 sent_at 으로 판단하므로 같이 풀린다
//  - 계산해 둔 금액은 남아 사장님 화면에서 그대로 보인다
// =========================================================
router.delete('/send/:business_id/:contract_id/:year/:month', mustOwnBusiness(), async (req, res) => {
  try {
    const { business_id, contract_id } = req.params;
    const year = Number(req.params.year);
    const month = Number(req.params.month);

    if (!Number.isInteger(year) || year < 2000 || year > 2200 ||
        !Number.isInteger(month) || month < 1 || month > 12) {
      return res.status(400).json({ success: false, message: '연월이 올바르지 않아요.' });
    }

    // 내 사업장 알바생인지 확인한다 (mustOwnBusiness 는 사업장만 본다)
    const info = await db.query(`
      SELECT sc.user_id, w.name AS workplace_name
      FROM staff_contracts sc
      JOIN workplaces w ON sc.workplace_id = w.id
      WHERE sc.id = $1 AND w.business_id = $2
    `, [contract_id, business_id]);

    if (info.rows.length === 0) {
      return res.status(403).json({
        success: false,
        error: 'FORBIDDEN',
        message: '이 사업장의 알바생이 아니에요',
      });
    }

    const r = await db.query(`
      UPDATE payroll_summaries SET sent_at = NULL
      WHERE contract_id = $1 AND year = $2 AND month = $3 AND sent_at IS NOT NULL
      RETURNING contract_id
    `, [contract_id, year, month]);

    if (r.rowCount === 0) {
      return res.status(404).json({ success: false, message: '보낸 적이 없는 명세서예요' });
    }

    // 받은 명세서가 말없이 사라지면 알바생이 혼란스럽다 (v38·v40 과 같은 이유)
    try {
      await sendPushToUser(db, info.rows[0].user_id, {
        title: '📨 급여명세서가 회수됐어요',
        body: `${info.rows[0].workplace_name} · ${month}월 명세서를 사장님이 거뒀어요`,
        data: { type: 'payslip_deleted', screen: 'worker/payslip' },
      });
    } catch (e) {
      console.warn('명세서 회수 푸시 실패:', e.message);
    }

    res.json({ success: true });
  } catch (err) {
    console.error('payslip 회수 error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
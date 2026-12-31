const express = require('express');
const router = express.Router();
const { serverError } = require('../utils/serverError');
const { calcTax } = require("../utils/tax");
const { SUM_PAID_AMOUNT } = require('../utils/workHours');
const { mustBeMe, mustOwnBusiness, mustTouchContract } = require('../utils/ownership');
const db = require('../db');
const { sendPushToUser } = require('../utils/push');
const { parseOwnerNote } = require('../utils/validate');

// =========================================================
// 공통: 한 계약(contract)의 해당 월 인정시간(billable, 없으면 실제) 합계
//  → 급여관리(/api/staff/payroll), 대시보드와 동일한 계산식
// =========================================================
async function getMonthlyPay(contract_id, year, month) {
  const q = await db.query(`
    SELECT COALESCE(SUM(
      (EXTRACT(EPOCH FROM (
        COALESCE(al.billable_clock_out, al.clock_out)
        - COALESCE(al.billable_clock_in, al.clock_in)
      )) / 3600) - COALESCE(al.break_minutes, 0) / 60.0
    ), 0) AS hours,
    ${SUM_PAID_AMOUNT} AS gross
    FROM attendance_logs al
    JOIN staff_contracts sc ON al.contract_id = sc.id
    WHERE al.contract_id = $1
      AND al.status = 'approved'
      AND al.clock_out IS NOT NULL
      AND EXTRACT(YEAR FROM (al.clock_in AT TIME ZONE 'Asia/Seoul')) = $2
      AND EXTRACT(MONTH FROM (al.clock_in AT TIME ZONE 'Asia/Seoul')) = $3
  `, [contract_id, year, month]);
  return {
    hours: Math.max(0, parseFloat(q.rows[0].hours) || 0),
    gross: Math.max(0, Math.round(Number(q.rows[0].gross) || 0)),
  };
}

// gross 는 기록마다의 시급으로 합산한 값이다 (v81). hourly_wage 는
// 화면에 보여줄 "지금 계약 시급" 일 뿐 금액 계산에 쓰지 않는다
function calcPay(hours, hourly_wage, gross) {
  const wage = parseInt(hourly_wage, 10) || 0;
  const tax = calcTax(gross);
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
// ⚠️ POST /calculate 는 지웠다 (v53).
//    본문의 hourly_wage 를 그대로 곱해 payroll_summaries 에 저장했고,
//    mustTouchContract 라 **알바생이 자기 급여 금액을 조작**할 수 있었다.
//    앱은 이 라우트를 어디서도 부르지 않았다 — payroll_summaries 는
//    POST /send 가 만든다. 다시 필요해지면 시급은 본문이 아니라
//    staff_contracts 에서 읽을 것.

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
    serverError(res, err);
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
        w.name AS workplace_name,
        sc.hourly_wage,
        COALESCE(SUM(
          (EXTRACT(EPOCH FROM (
            COALESCE(al.billable_clock_out, al.clock_out)
            - COALESCE(al.billable_clock_in, al.clock_in)
          )) / 3600) - COALESCE(al.break_minutes, 0) / 60.0
        ), 0) AS hours,
        ${SUM_PAID_AMOUNT} AS gross,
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
      WHERE w.business_id = $1
      GROUP BY sc.id, u.name, w.name, sc.hourly_wage
      -- 그만둔 사람도 **그 달 근무가 있으면** 보여준다 (v84)
      -- status='active' 만 보면, 12월 중순에 그만둔 사람의 12월 수입이
      -- 아직 못 받은 돈인데도 화면에서 사라진다. 다음 달이 되면 그 달
      -- 근무가 없어 자연히 빠진다. (sc.id 가 PK 라 HAVING 에서 sc.* 를 쓸 수 있다)
      -- 이미 명세서가 나간 사람도 남겨 둔다(회수할 수 있어야 하므로)
      HAVING sc.status = 'active' OR COUNT(al.id) > 0 OR COUNT(ps.contract_id) > 0
      ORDER BY u.name ASC, w.name ASC
    `, [business_id, y, m]);

    let grossSum = 0;
    let taxSum = 0;
    let sentCount = 0;

    const staff = result.rows.map((r) => {
      const hours = Math.max(0, parseFloat(r.hours) || 0);
      const p = calcPay(hours, r.hourly_wage, Math.max(0, Math.round(Number(r.gross) || 0)));
      grossSum += p.gross;
      taxSum += p.tax;
      const sent = !!r.sent_at;
      if (sent) sentCount++;
      return {
        contract_id: r.contract_id,
        worker_name: r.worker_name,
        workplace_name: r.workplace_name,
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
    serverError(res, err);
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

      const monthly = await getMonthlyPay(cid, year, month);
      const p = calcPay(monthly.hours, hourly_wage, monthly.gross);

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
    serverError(res, err);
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
    serverError(res, err);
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
        sc.user_id AS worker_user_id,
        COALESCE(w.name, sc.workplace_name) AS workplace_name
      FROM payroll_summaries ps
      JOIN staff_contracts sc ON ps.contract_id = sc.id
      LEFT JOIN workplaces w ON sc.workplace_id = w.id
      WHERE ps.contract_id = $1 AND ps.year = $2 AND ps.month = $3
    `, [contract_id, year, month]);

    if (sumQ.rows.length === 0) {
      return res.status(404).json({ success: false, message: '급여명세서를 찾을 수 없어요.' });
    }
    const s = sumQ.rows[0];

    // 🔒 회수한 명세서는 알바생에게 다시 보이면 안 된다 (v73)
    //
    //    회수(v42)는 행을 지우지 않고 sent_at 만 비운다. 목록
    //    (worker-list)은 sent_at IS NOT NULL 로 거르는데 **상세는
    //    아무 조건이 없어서**, 발송 알림을 뒤늦게 누르면 이미 회수된
    //    명세서가 그대로 열렸다. 사장님이 금액을 고쳐 다시 보내려고
    //    회수했는데 알바생은 옛 금액을 보고 있는 셈이다.
    //
    //    사장님은 발송 전 금액을 볼 권리가 있으므로 그대로 둔다.
    //    가드(mustTouchContract)가 양쪽을 통과시키니 여기서 가른다
    //    — "볼 수 있는가" 와 "누가 볼 수 있는가" 는 다른 질문이다 (v53)
    const isWorker = req.me && Number(req.me.id) === Number(s.worker_user_id);
    if (isWorker && !s.sent_at) {
      return res.status(404).json({
        success: false,
        message: '사장님이 회수한 급여명세서예요. 다시 보내면 알림이 와요.',
      });
    }

    // 근무기록 (인정시간 기준 - 급여와 일치)
    const logsQ = await db.query(`
      SELECT
        al.clock_in,
        al.clock_out,
        al.billable_clock_in,
        al.billable_clock_out,
        al.hourly_wage AS log_wage,   -- 박힌 값이 있을 때만 쓴다 (없으면 역산, v81)
        (EXTRACT(EPOCH FROM (
          COALESCE(al.billable_clock_out, al.clock_out)
          - COALESCE(al.billable_clock_in, al.clock_in)
        )) / 3600) - COALESCE(al.break_minutes, 0) / 60.0 AS hours
      FROM attendance_logs al
      WHERE al.contract_id = $1
        AND al.status = 'approved'
        AND al.clock_out IS NOT NULL
        AND EXTRACT(YEAR FROM (al.clock_in AT TIME ZONE 'Asia/Seoul')) = $2
        AND EXTRACT(MONTH FROM (al.clock_in AT TIME ZONE 'Asia/Seoul')) = $3
      ORDER BY al.clock_in DESC
    `, [contract_id, year, month]);

    // 급여명세서는 보낸 시점의 숫자가 진실이다. 총액·시간은
    // payroll_summaries 에 박혀 있는데 시급만 계약의 현재 값을 읽어서,
    // 시급을 올리면 **같은 명세서 안에서** "시급 12,000원 × 1시간 →
    // 총액 10,320원" 이 됐다. 근로기준법 제48조가 계산 방법을 요구하는
    // 서류인데 계산식이 안 맞는 셈이다.
    //
    // v81 부터 새 기록에는 당시 시급이 박히지만 옛 기록은 알 길이 없다.
    // 그래서 저장된 총액에서 역산한다 — 그 명세서 안에서는 늘 맞는다.
    const contractWage = parseInt(s.hourly_wage, 10) || 0;
    const storedHours = (Number(s.total_minutes) || 0) / 60;
    const wage =
      storedHours > 0 && Number(s.gross_pay) > 0
        ? Math.round(Number(s.gross_pay) / storedHours)
        : contractWage;
    const logs = logsQ.rows.map((r) => {
      const hours = Math.max(0, parseFloat(r.hours) || 0);
      return {
        clock_in: r.billable_clock_in || r.clock_in,
        clock_out: r.billable_clock_out || r.clock_out,
        hours: Math.round(hours * 100) / 100,
        // 기록에 박힌 시급이 있으면 그것, 없으면 명세서에서 역산한 값
        pay: Math.round(hours * (parseInt(r.log_wage, 10) || wage)),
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
    serverError(res, err);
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

    // 회수 사유 (v90). DELETE 본문은 중간 단계에서 흘릴 수 있어 쿼리도 본다
    const rawNote =
      req.body?.owner_note !== undefined ? req.body.owner_note : req.query.owner_note;
    const note = parseOwnerNote(rawNote);
    if (!note.ok) return res.status(400).json({ success: false, message: note.message });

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
        // 사유를 적었으면 그대로 싣는다. 돈이 걸린 문서가 말없이
        // 사라지면 알바생은 왜인지 물을 곳도 없다 (v90)
        body: note.value
          ? `${info.rows[0].workplace_name} ${month}월 · ${note.value}`
          : `${info.rows[0].workplace_name} · ${month}월 명세서를 사장님이 거뒀어요`,
        data: { type: 'payslip_deleted', screen: 'worker/payslip' },
      });
    } catch (e) {
      console.warn('명세서 회수 푸시 실패:', e.message);
    }

    res.json({ success: true });
  } catch (err) {
    console.error('payslip 회수 error:', err);
    serverError(res, err);
  }
});

module.exports = router;
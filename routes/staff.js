const express = require('express');
const router = express.Router();
const { serverError } = require('../utils/serverError');
const { calcTax } = require("../utils/tax");
const { SUM_PAID_AMOUNT } = require('../utils/workHours');
const { mustOwnBusiness, mustOwnContract, mustTouchContract } = require('../utils/ownership');
const { parseHourlyWage } = require('../utils/validate');
const pool = require('../db');

// 1. 내 사업장에 등록된 알바생 목록 조회 (시간대 + 계약 상태 포함)
router.get('/list/:business_id', mustOwnBusiness(), async (req, res) => {
  try {
    const { business_id } = req.params;

    const result = await pool.query(`
      SELECT 
        sc.id AS contract_id,
        sc.user_id,
        sc.workplace_id,
        sc.hourly_wage,
        sc.work_days,
        sc.status,
        sc.shift_id,
        sc.created_at,
        u.name AS worker_name,
        u.phone AS worker_phone,
        w.name AS workplace_name,
        ws.name AS shift_name,
        ws.start_time AS shift_start_time,
        ws.end_time AS shift_end_time,
        (
          SELECT COALESCE(SUM(
            (EXTRACT(EPOCH FROM (COALESCE(al.billable_clock_out, al.clock_out)
            - COALESCE(al.billable_clock_in, al.clock_in))) / 3600) - COALESCE(al.break_minutes, 0) / 60.0
          ), 0)
          FROM attendance_logs al
          WHERE al.contract_id = sc.id
            AND al.clock_out IS NOT NULL
            AND al.status = 'approved'
            AND EXTRACT(MONTH FROM (al.clock_in AT TIME ZONE 'Asia/Seoul')) = EXTRACT(MONTH FROM (now() AT TIME ZONE 'Asia/Seoul'))
            AND EXTRACT(YEAR FROM (al.clock_in AT TIME ZONE 'Asia/Seoul')) = EXTRACT(YEAR FROM (now() AT TIME ZONE 'Asia/Seoul'))
        ) AS month_hours,
        (
          -- 이번 달 급여. **앱이 시간 × 시급으로 곱하면 안 된다** (v83)
          -- 기록마다 그때의 시급이 박혀 있어(v81), 시급을 올리면 지난
          -- 근무까지 새 시급으로 계산돼 홈·급여 탭과 숫자가 갈린다.
          SELECT ${SUM_PAID_AMOUNT}
          FROM attendance_logs al
          WHERE al.contract_id = sc.id
            AND al.clock_out IS NOT NULL
            AND al.status = 'approved'
            AND EXTRACT(MONTH FROM (al.clock_in AT TIME ZONE 'Asia/Seoul')) = EXTRACT(MONTH FROM (now() AT TIME ZONE 'Asia/Seoul'))
            AND EXTRACT(YEAR FROM (al.clock_in AT TIME ZONE 'Asia/Seoul')) = EXTRACT(YEAR FROM (now() AT TIME ZONE 'Asia/Seoul'))
        ) AS month_gross,
        (
          -- 지금 근무중 = 오늘(한국시간) 승인된 출근 기록인데 아직 퇴근을 안 찍은 것.
          -- 날짜·상태 조건이 없으면 몇 달 전 미퇴근 기록 하나로 계속 근무중이 된다.
          SELECT COUNT(*)
          FROM attendance_logs al
          WHERE al.contract_id = sc.id
            AND al.clock_out IS NULL
            AND al.status = 'approved'
            AND (al.clock_in AT TIME ZONE 'Asia/Seoul')::date
                = (now() AT TIME ZONE 'Asia/Seoul')::date
        ) AS working_now,
        (
          SELECT ec.status
          FROM employment_contracts ec
          WHERE ec.staff_contract_id = sc.id
          ORDER BY ec.created_at DESC
          LIMIT 1
        ) AS contract_status
      FROM staff_contracts sc
      JOIN users u ON sc.user_id = u.id
      JOIN workplaces w ON sc.workplace_id = w.id
      LEFT JOIN workplace_shifts ws ON sc.shift_id = ws.id
      WHERE w.business_id = $1
      ORDER BY sc.created_at DESC
    `, [business_id]);

    res.json({ success: true, staff: result.rows });
  } catch (err) {
    console.error('알바생 목록 조회 에러:', err);
    serverError(res, err);
  }
});

// 2. 알바생 상세 정보 조회 (이번달 출퇴근 기록 + 시간대 포함)
router.get('/detail/:contract_id', mustTouchContract(), async (req, res) => {
  try {
    const { contract_id } = req.params;

    const contractResult = await pool.query(`
      SELECT 
        sc.*,
        u.name AS worker_name,
        u.phone AS worker_phone,
        w.name AS workplace_name,
        ws.name AS shift_name,
        ws.start_time AS shift_start_time,
        ws.end_time AS shift_end_time
      FROM staff_contracts sc
      JOIN users u ON sc.user_id = u.id
      JOIN workplaces w ON sc.workplace_id = w.id
      LEFT JOIN workplace_shifts ws ON sc.shift_id = ws.id
      WHERE sc.id = $1
    `, [contract_id]);

    if (contractResult.rows.length === 0) {
      return res.status(404).json({ success: false, error: '알바생 정보를 찾을 수 없습니다' });
    }

    const logsResult = await pool.query(`
      SELECT *
      FROM attendance_logs
      WHERE contract_id = $1
        AND EXTRACT(MONTH FROM (clock_in AT TIME ZONE 'Asia/Seoul')) = EXTRACT(MONTH FROM (now() AT TIME ZONE 'Asia/Seoul'))
        AND EXTRACT(YEAR FROM (clock_in AT TIME ZONE 'Asia/Seoul')) = EXTRACT(YEAR FROM (now() AT TIME ZONE 'Asia/Seoul'))
      ORDER BY clock_in DESC
    `, [contract_id]);

    res.json({ 
      success: true, 
      contract: contractResult.rows[0],
      logs: logsResult.rows
    });
  } catch (err) {
    console.error('알바생 상세 조회 에러:', err);
    serverError(res, err);
  }
});

// 3. 알바생 상태 변경 (active / inactive)
router.put('/status/:contract_id', mustOwnContract(), async (req, res) => {
  try {
    const { contract_id } = req.params;
    const { status } = req.body;

    const result = await pool.query(`
      UPDATE staff_contracts
      SET status = $1
      WHERE id = $2
      RETURNING *
    `, [status, contract_id]);

    res.json({ 
      success: true, 
      contract: result.rows[0],
      message: status === 'active' ? '활성화되었습니다' : '비활성화되었습니다'
    });
  } catch (err) {
    console.error('알바생 상태 변경 에러:', err);
    serverError(res, err);
  }
});

// 4. 알바생 시간대 배정/변경/해제 (신규 v9)
router.put('/shift/:contract_id', mustOwnContract(), async (req, res) => {
  try {
    const { contract_id } = req.params;
    const { shift_id } = req.body;  // null이면 자유 근무로 해제

    // shift_id가 있으면 해당 시간대가 이 알바의 사업장 소속인지 검증
    if (shift_id !== null && shift_id !== undefined) {
      const checkResult = await pool.query(`
        SELECT ws.id
        FROM workplace_shifts ws
        JOIN staff_contracts sc ON ws.workplace_id = sc.workplace_id
        WHERE ws.id = $1 AND sc.id = $2
      `, [shift_id, contract_id]);

      if (checkResult.rows.length === 0) {
        return res.status(400).json({ 
          success: false, 
          error: '이 알바생의 사업장에 존재하지 않는 시간대입니다' 
        });
      }
    }

    const result = await pool.query(`
      UPDATE staff_contracts
      SET shift_id = $1
      WHERE id = $2
      RETURNING *
    `, [shift_id || null, contract_id]);

    if (result.rows.length === 0) {
      return res.status(404).json({ 
        success: false, 
        error: '알바생을 찾을 수 없습니다' 
      });
    }

    res.json({ 
      success: true, 
      contract: result.rows[0],
      message: shift_id ? '시간대가 배정됐어요' : '자유 근무로 변경됐어요'
    });
  } catch (err) {
    console.error('알바생 시간대 변경 에러:', err);
    serverError(res, err);
  }
});

// =========================================================
// 🆕 시급 설정/변경 (사람별)
//    PUT /api/staff/wage/:contract_id   body: { hourly_wage }
//    QR로 연결된 알바생은 시급이 0으로 시작하므로 사업자가 여기서 설정
// =========================================================
router.put('/wage/:contract_id', mustOwnContract(), async (req, res) => {
  try {
    const { contract_id } = req.params;
    const { hourly_wage } = req.body;

    // 상한이 없으면 0 을 잘못 붙인 시급이 그대로 저장돼 급여·세금·
    // 명세서가 전부 그 숫자로 계산된다 (v21 플랫폼 수입과 같은 함정)
    const checked = parseHourlyWage(hourly_wage);
    if (!checked.ok) {
      return res.status(400).json({ success: false, message: checked.message });
    }
    const wage = checked.value;

    const result = await pool.query(`
      UPDATE staff_contracts
      SET hourly_wage = $1
      WHERE id = $2
      RETURNING *
    `, [wage, contract_id]);

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: '알바생을 찾을 수 없습니다',
      });
    }

    // 서명된 근로계약서에 다른 시급이 적혀 있으면 알려 준다 (v82)
    //
    // 막지는 않는다 — 시급 인상은 정당하고, 올릴 때마다 계약서를 새로
    // 쓰게 하면 못 쓴다. 다만 **알바생이 서명한 금액과 다르다는 사실은
    // 사장님이 알아야 한다.** 모르고 낮춰 두면 그대로 임금 다툼이다.
    let signedWage = null;
    try {
      const doc = await pool.query(
        `SELECT hourly_wage FROM employment_contracts
         WHERE staff_contract_id = $1 AND status = 'signed'
           AND COALESCE(hourly_wage, 0) > 0
         ORDER BY signed_at DESC NULLS LAST LIMIT 1`,
        [contract_id]
      );
      if (doc.rows.length > 0) {
        const w = parseInt(doc.rows[0].hourly_wage, 10) || 0;
        if (w > 0 && w !== wage) signedWage = w;
      }
    } catch (e) {
      console.warn('계약서 시급 조회 실패:', e.message);
    }

    res.json({
      success: true,
      contract: result.rows[0],
      signed_contract_wage: signedWage,
      message: signedWage
        ? `시급이 ${wage.toLocaleString()}원으로 설정됐어요.\n서명된 근로계약서에는 ${signedWage.toLocaleString()}원으로 적혀 있어요.`
        : `시급이 ${wage.toLocaleString()}원으로 설정됐어요`,
    });
  } catch (err) {
    console.error('알바생 시급 변경 에러:', err);
    serverError(res, err);
  }
});

// 5. 알바생 해고 (계약 삭제)
// ✅ 고용 종료 (v67 에서 고침)
//
// 전에는 `DELETE FROM staff_contracts` 로 계약 행을 통째로 지웠다. 두 가지가 잘못됐다:
//
// 1. **기록이 있는 알바생은 아예 지워지지 않았다.** attendance_logs·payroll_summaries
//    가 그 계약을 가리켜 외래키에 걸리고 500 이 났다. 앱 확인창은
//    "모든 출퇴근 기록도 삭제됩니다" 라고 약속하는데 실제로는 아무 일도
//    일어나지 않았다 — v32 에서 걷어낸 가짜 "신고 완료" 와 같은 거짓말이다.
// 2. **지워졌다면 그게 더 나빴다.** 사장님에게는 임금대장·근로계약서를 3년
//    보관할 의무가 있고(근로기준법 제42조), 알바생은 받은 급여명세서를 볼 수
//    있어야 한다. v34 계정 삭제에서 세운 그 원칙이 해고 버튼 하나로 깨졌다.
//
// 알바생 쪽 "일하는 곳 지우기"(contract.js)도 행을 지우지 않는다. 같은 자원인데
// 사장님 쪽만 달랐던 것이다. 이제 양쪽 모두 status 만 바꾼다.
router.delete('/:contract_id', mustOwnContract(), async (req, res) => {
  try {
    const { contract_id } = req.params;

    const r = await pool.query(
      `UPDATE staff_contracts SET status = 'ended' WHERE id = $1 RETURNING id`,
      [contract_id]
    );
    if (r.rowCount === 0) {
      return res.status(404).json({ error: 'NOT_FOUND', message: '이미 종료된 계약이에요.' });
    }

    res.json({
      success: true,
      message: '고용을 종료했어요. 지난 출퇴근 기록과 급여명세서는 그대로 남아요.',
    });
  } catch (err) {
    console.error('고용 종료 에러:', err);
    serverError(res, err);
  }
});

// =========================================================
// 🆕 6. 사업자 홈 대시보드 요약 (실제 DB 연동)
//    GET /api/staff/dashboard/:business_id
//    반환: 등록 알바생 수 / 오늘 출근 / 오늘 총 근무시간 /
//          이번달 급여·원천징수 / 승인 대기 / 오늘 출퇴근 현황 목록
//    ※ '오늘' / '이번달'은 한국시간(Asia/Seoul) 기준
// =========================================================
router.get('/dashboard/:business_id', mustOwnBusiness(), async (req, res) => {
  try {
    const { business_id } = req.params;

    // (1) 등록 알바생 수 (active)
    const staffCountQ = await pool.query(`
      SELECT COUNT(*)::int AS cnt
      FROM staff_contracts sc
      JOIN workplaces w ON sc.workplace_id = w.id
      WHERE w.business_id = $1 AND sc.status = 'active'
    `, [business_id]);
    const staff_count = staffCountQ.rows[0].cnt;

    // (2) 오늘 출퇴근 현황 (한국시간 기준 오늘 clock_in 기록)
    const todayQ = await pool.query(`
      SELECT 
        al.id, al.clock_in, al.clock_out, al.status,
        u.name AS worker_name, w.name AS workplace_name
      FROM attendance_logs al
      JOIN staff_contracts sc ON al.contract_id = sc.id
      JOIN users u ON sc.user_id = u.id
      JOIN workplaces w ON sc.workplace_id = w.id
      WHERE w.business_id = $1
        AND (al.clock_in AT TIME ZONE 'Asia/Seoul')::date
            = (now() AT TIME ZONE 'Asia/Seoul')::date
      ORDER BY al.clock_in ASC
    `, [business_id]);
    const today_attendance = todayQ.rows;

    // 오늘 출근 인원 (거절 제외)
    const today_present = today_attendance.filter(a => a.status !== 'rejected').length;

    // (3) 오늘 총 근무시간 (approved, 진행중이면 현재까지)
    const hoursQ = await pool.query(`
      SELECT COALESCE(SUM(
        GREATEST(0,
          EXTRACT(EPOCH FROM (
            COALESCE(al.billable_clock_out, al.clock_out, now())
            - COALESCE(al.billable_clock_in, al.clock_in)
          )) / 3600
          - COALESCE(al.break_minutes, 0) / 60.0
        )
      ), 0) AS hours
      FROM attendance_logs al
      JOIN staff_contracts sc ON al.contract_id = sc.id
      JOIN workplaces w ON sc.workplace_id = w.id
      WHERE w.business_id = $1
        AND al.status = 'approved'
        AND (al.clock_in AT TIME ZONE 'Asia/Seoul')::date
            = (now() AT TIME ZONE 'Asia/Seoul')::date
    `, [business_id]);
    const today_hours = Math.round(Number(hoursQ.rows[0].hours) * 10) / 10;

    // (4) 이번달 급여 지급 예정 + 원천징수 (approved & 퇴근완료, billable 우선)
    const payQ = await pool.query(`
      SELECT COALESCE(SUM(
        ((EXTRACT(EPOCH FROM (
          COALESCE(al.billable_clock_out, al.clock_out)
          - COALESCE(al.billable_clock_in, al.clock_in)
        )) / 3600) - COALESCE(al.break_minutes, 0) / 60.0) * COALESCE(al.hourly_wage, sc.hourly_wage)
      ), 0) AS gross
      FROM attendance_logs al
      JOIN staff_contracts sc ON al.contract_id = sc.id
      JOIN workplaces w ON sc.workplace_id = w.id
      WHERE w.business_id = $1
        AND al.status = 'approved'
        AND al.clock_out IS NOT NULL
        AND EXTRACT(MONTH FROM (al.clock_in AT TIME ZONE 'Asia/Seoul'))
            = EXTRACT(MONTH FROM (now() AT TIME ZONE 'Asia/Seoul'))
        AND EXTRACT(YEAR FROM (al.clock_in AT TIME ZONE 'Asia/Seoul'))
            = EXTRACT(YEAR FROM (now() AT TIME ZONE 'Asia/Seoul'))
    `, [business_id]);
    const month_gross = Math.round(Number(payQ.rows[0].gross));
    const month_tax = calcTax(month_gross);

    // (5) 승인 대기 건수
    const pendingQ = await pool.query(`
      SELECT COUNT(*)::int AS cnt
      FROM attendance_logs al
      JOIN staff_contracts sc ON al.contract_id = sc.id
      JOIN workplaces w ON sc.workplace_id = w.id
      WHERE w.business_id = $1 AND al.status = 'pending'
    `, [business_id]);
    const pending_count = pendingQ.rows[0].cnt;

    res.json({
      success: true,
      dashboard: {
        staff_count,
        today_present,
        today_hours,
        month_gross,
        month_tax,
        pending_count,
        today_attendance,
      },
    });
  } catch (err) {
    console.error('대시보드 조회 에러:', err);
    serverError(res, err);
  }
});

// =========================================================
// 🆕 7. [v15] 사업자 월별 급여관리 (급여관리 화면 owner/pay.tsx 전용)
//    GET /api/staff/payroll/:business_id?year=&month=
//    - 대시보드(/dashboard (4))와 "동일한 계산식": 인정시간(billable, 없으면 실제) × 시급
//      → owner 홈 화면 '이번달 총 급여 지급 예정'과 100% 일치
//    - 알바생별 급여 + 합계(총지급 / 원천징수 3.3% / 실지급) 반환
//    - '이번달' 판정은 한국시간(Asia/Seoul) 기준
// =========================================================
router.get('/payroll/:business_id', mustOwnBusiness(), async (req, res) => {
  try {
    const { business_id } = req.params;
    const y = parseInt(req.query.year, 10) || new Date().getFullYear();
    const m = parseInt(req.query.month, 10) || (new Date().getMonth() + 1);

    const result = await pool.query(`
      SELECT
        sc.id AS contract_id,
        u.name AS worker_name,
        sc.hourly_wage,
        COALESCE(SUM(
          (EXTRACT(EPOCH FROM (
            COALESCE(al.billable_clock_out, al.clock_out)
            - COALESCE(al.billable_clock_in, al.clock_in)
          )) / 3600) - COALESCE(al.break_minutes, 0) / 60.0
        ), 0) AS hours,
        ${SUM_PAID_AMOUNT} AS gross
      FROM staff_contracts sc
      JOIN workplaces w ON sc.workplace_id = w.id
      JOIN users u ON sc.user_id = u.id
      LEFT JOIN attendance_logs al
        ON al.contract_id = sc.id
        AND al.status = 'approved'
        AND al.clock_out IS NOT NULL
        AND EXTRACT(YEAR FROM (al.clock_in AT TIME ZONE 'Asia/Seoul')) = $2
        AND EXTRACT(MONTH FROM (al.clock_in AT TIME ZONE 'Asia/Seoul')) = $3
      WHERE w.business_id = $1
      GROUP BY sc.id, u.name, sc.hourly_wage
      -- 그만둔 사람도 **그 달 근무가 있으면** 보여준다 (v84)
      -- status='active' 만 보면, 12월 중순에 그만둔 사람의 12월 수입이
      -- 아직 못 받은 돈인데도 화면에서 사라진다. 다음 달이 되면 그 달
      -- 근무가 없어 자연히 빠진다. (sc.id 가 PK 라 HAVING 에서 sc.* 를 쓸 수 있다)
      HAVING sc.status = 'active' OR COUNT(al.id) > 0
      ORDER BY u.name ASC
    `, [business_id, y, m]);

    let rawGross = 0;
    const staff = result.rows.map((r) => {
      const hours = Math.max(0, parseFloat(r.hours) || 0);
      const wage = parseInt(r.hourly_wage, 10) || 0;
      // 금액은 기록마다의 시급으로 합산한 값을 쓴다 (v81).
      // wage 는 화면에 보여줄 "지금 계약 시급" 일 뿐이다
      const raw = Math.max(0, Number(r.gross) || 0);
      rawGross += raw;
      const gross = Math.round(raw);
      const tax = calcTax(gross);
      return {
        contract_id: r.contract_id,
        worker_name: r.worker_name,
        hourly_wage: wage,
        hours: Math.round(hours * 10) / 10, // 소수 1자리
        gross,
        net: gross - tax,
      };
    });

    // 합계는 raw 합을 한 번에 반올림 → owner 홈 대시보드 금액과 동일
    const gross_total = Math.round(rawGross);
    const tax_total = calcTax(gross_total);
    const net_total = gross_total - tax_total;

    // 급여 많은 순 정렬
    staff.sort((a, b) => b.gross - a.gross);

    res.json({
      success: true,
      year: y,
      month: m,
      summary: {
        gross_total,
        tax_amount: tax_total,
        net_total,
      },
      staff,
    });
  } catch (err) {
    console.error('급여관리 조회 에러:', err);
    serverError(res, err);
  }
});

module.exports = router;
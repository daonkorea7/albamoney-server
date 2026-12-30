// server/routes/contract.js
const express = require('express');
const router = express.Router();
const { serverError } = require('../utils/serverError');
const { calcTax } = require("../utils/tax");
const { mustBeContractWorker, mustBeMe, mustOwnEarning, mustOwnWorkplace, mustTouchContract } = require('../utils/ownership');
const { parseHourlyWage, parseWorkplaceName, parseDateString } = require('../utils/validate');
const { SUM_PAID_AMOUNT, LOG_WAGE } = require('../utils/workHours');
const db = require('../db');

// ✅ 플랫폼 수입 입력값 검증
// platform_earnings.amount / delivery_count 는 PostgreSQL integer(최대 21억 4748만)라
// 그냥 넘기면 DB가 "out of range"로 터지고 앱에는 이유 없는 500만 간다.
// 여기서 미리 걸러 한국어 메시지와 400으로 돌려준다.
const PG_INT_MAX = 2147483647;

function validateEarningInput(amount, delivery_count) {
  if (amount === null || amount === undefined || amount === '') {
    return '금액을 입력해주세요';
  }
  const amt = Number(amount);
  if (!Number.isFinite(amt) || !Number.isInteger(amt)) {
    return '금액은 원 단위 정수로 입력해주세요';
  }
  if (amt <= 0) return '금액은 0보다 커야 해요';
  if (amt > PG_INT_MAX) return '금액이 너무 커요 (최대 21억원)';

  if (delivery_count !== null && delivery_count !== undefined && delivery_count !== '') {
    const cnt = Number(delivery_count);
    if (!Number.isFinite(cnt) || !Number.isInteger(cnt)) {
      return '건수는 정수로 입력해주세요';
    }
    if (cnt < 0) return '건수는 0 이상이어야 해요';
    if (cnt > PG_INT_MAX) return '건수가 너무 커요';
  }
  return null;
}

// 메모 길이 제한 (v86). 전에는 무제한이라 5,000자도 그대로 들어갔다
function checkMemo(memo) {
  if (memo === null || memo === undefined) return null;
  if (String(memo).length > 200) return '메모는 200자까지 쓸 수 있어요.';
  return null;
}

// 플랫폼 수입은 **플랫폼 알바처에만** 넣을 수 있다 (v86).
// mustBeContractWorker 는 "내 계약인가" 만 보므로 시급제 알바처에도
// 들어갔다. 들어가면 그 카드에는 금액이 뜨는데 월 합계는
// workplace_type='platform' 으로 걸러서 안 잡힌다 — 숫자가 갈린다
async function rejectIfNotPlatform(contract_id) {
  const r = await db.query(
    "SELECT workplace_type FROM staff_contracts WHERE id = $1",
    [contract_id]
  );
  if (r.rows.length === 0) return '일하는 곳을 찾을 수 없어요.';
  if (r.rows[0].workplace_type !== 'platform') {
    return '배달·플랫폼 수입은 플랫폼 일하는 곳에만 기록할 수 있어요.';
  }
  return null;
}

// 빈 문자열도 null로 (integer 컬럼에 ""를 넣으면 터진다)
function normalizeCount(v) {
  if (v === null || v === undefined || v === '') return null;
  return Number(v);
}

// ✅ 알바처 등록 (직접입력 타입)
router.post('/workplace/manual', mustBeMe(), async (req, res) => {
  const { user_id, workplace_name, hourly_wage, work_days, work_start, work_end } = req.body;
  try {
    const wage = parseHourlyWage(hourly_wage);
    if (!wage.ok) return res.status(400).json({ success: false, message: wage.message });
    const wpName = parseWorkplaceName(workplace_name);
    if (!wpName.ok) return res.status(400).json({ success: false, message: wpName.message });

    const result = await db.query(
      `INSERT INTO staff_contracts
        (user_id, workplace_id, workplace_type, workplace_name, hourly_wage, work_days, work_start, work_end, status)
       VALUES ($1, NULL, 'manual', $2, $3, $4, $5, $6, 'active')
       RETURNING *`,
      [user_id, wpName.value, wage.value, JSON.stringify(work_days), work_start, work_end]
    );
    res.json({ success: true, contract: result.rows[0] });
  } catch (err) {
    console.error('manual workplace error:', err);
    serverError(res, err);
  }
});

// ✅ 알바처 등록 (플랫폼 타입)
router.post('/workplace/platform', mustBeMe(), async (req, res) => {
  const { user_id, workplace_name, platform_type } = req.body;
  try {
    const wpName = parseWorkplaceName(workplace_name);
    if (!wpName.ok) return res.status(400).json({ success: false, message: wpName.message });

    const result = await db.query(
      `INSERT INTO staff_contracts
        (user_id, workplace_id, workplace_type, workplace_name, hourly_wage, work_days, status)
       VALUES ($1, NULL, 'platform', $2, 0, '[]', 'active')
       RETURNING *`,
      [user_id, wpName.value]
    );
    res.json({ success: true, contract: result.rows[0] });
  } catch (err) {
    console.error('platform workplace error:', err);
    serverError(res, err);
  }
});

// ✅ 알바처 목록 조회 (workplaces JOIN으로 attendance_mode 포함)
router.get('/workplace/list/:user_id', mustBeMe(), async (req, res) => {
  const { user_id } = req.params;
  try {
    const result = await db.query(
      `SELECT 
         sc.id,
         sc.id AS contract_id,
         sc.workplace_id,
         sc.workplace_type AS type,
         sc.workplace_name,
         sc.hourly_wage,
         sc.work_days,
         sc.work_start,
         sc.work_end,
         sc.status,
         sc.created_at,
         w.attendance_mode,
         w.qr_code,
         COALESCE(
           (SELECT SUM(pe.amount) 
            FROM platform_earnings pe 
            WHERE pe.contract_id = sc.id
              AND EXTRACT(MONTH FROM pe.earned_date) = EXTRACT(MONTH FROM (now() AT TIME ZONE 'Asia/Seoul'))
              AND EXTRACT(YEAR FROM pe.earned_date) = EXTRACT(YEAR FROM (now() AT TIME ZONE 'Asia/Seoul'))
           ), 0
         ) AS this_month_platform,
         COALESCE(
           (SELECT ROUND(SUM((EXTRACT(EPOCH FROM (COALESCE(al.billable_clock_out, al.clock_out)
            - COALESCE(al.billable_clock_in, al.clock_in)))/3600) - COALESCE(al.break_minutes, 0) / 60.0)::numeric, 1)
            FROM attendance_logs al
            WHERE al.contract_id = sc.id
              AND al.status = 'approved'
              AND EXTRACT(MONTH FROM (al.clock_in AT TIME ZONE 'Asia/Seoul')) = EXTRACT(MONTH FROM (now() AT TIME ZONE 'Asia/Seoul'))
              AND EXTRACT(YEAR FROM (al.clock_in AT TIME ZONE 'Asia/Seoul')) = EXTRACT(YEAR FROM (now() AT TIME ZONE 'Asia/Seoul'))
           ), 0
         ) AS this_month_hours
       FROM staff_contracts sc
       LEFT JOIN workplaces w ON sc.workplace_id = w.id
       WHERE sc.user_id = $1 AND sc.status = 'active'
       ORDER BY sc.created_at DESC`,
      [user_id]
    );
    res.json({ success: true, workplaces: result.rows });
  } catch (err) {
    console.error('workplace list error:', err);
    serverError(res, err);
  }
});

// ✅ 알바처 삭제 — 알바생이 그만두는 것
//    행을 지우지 않는다. 출퇴근 기록·급여명세서가 이 계약을 가리키고,
//    사장님에게는 3년 보관 의무가 있다 (v34·v67 과 같은 이유).
//    'inactive'(사장님의 "잠시 쉼")가 아니라 'ended' 다 — 그만둔 것이다.
router.delete('/workplace/:contract_id', mustTouchContract(), async (req, res) => {
  const { contract_id } = req.params;
  try {
    await db.query(`UPDATE staff_contracts SET status = 'ended' WHERE id = $1`, [contract_id]);
    res.json({ success: true });
  } catch (err) {
    serverError(res, err);
  }
});

// ✅ 플랫폼 수입 등록 (delivery_count = 건수, 선택 입력 → 없으면 null)
router.post('/earnings', mustBeContractWorker(), async (req, res) => {
  const { contract_id, earned_date, amount, memo, delivery_count } = req.body;
  const invalid = validateEarningInput(amount, delivery_count);
  if (invalid) return res.status(400).json({ error: invalid });
  // 날짜·메모·알바처 종류 검증 (v86)
  //
  // 전에는 날짜를 아예 안 봐서, 빠뜨리거나 'abc' 를 보내면 DB 가
  // 거부하고 앱엔 이유 없는 500 만 갔다 (v21 금액·v49 시급과 같은 함정).
  // '2026/12/30' 처럼 형식이 달라도 PostgreSQL 이 받아 버렸다.
  const d = parseDateString(earned_date);
  if (!d.ok) return res.status(400).json({ message: d.message });
  const memoErr = checkMemo(memo);
  if (memoErr) return res.status(400).json({ message: memoErr });
  const notPlatform = await rejectIfNotPlatform(contract_id);
  if (notPlatform) return res.status(400).json({ message: notPlatform });
  try {
    const result = await db.query(
      `INSERT INTO platform_earnings (contract_id, earned_date, amount, memo, delivery_count)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [contract_id, d.value, Number(amount), memo || '', normalizeCount(delivery_count)]
    );
    res.json({ success: true, earning: result.rows[0] });
  } catch (err) {
    console.error('earnings error:', err);
    serverError(res, err);
  }
});

// ✅ 플랫폼 수입 목록 조회 (SELECT * 이므로 delivery_count 자동 포함)
router.get('/earnings/:contract_id', mustBeContractWorker(), async (req, res) => {
  const { contract_id } = req.params;
  const { year, month } = req.query;
  try {
    let query = `SELECT * FROM platform_earnings WHERE contract_id = $1`;
    const params = [contract_id];
    if (year && month) {
      query += ` AND EXTRACT(YEAR FROM earned_date) = $2 AND EXTRACT(MONTH FROM earned_date) = $3`;
      params.push(year, month);
    }
    query += ` ORDER BY earned_date DESC`;
    const result = await db.query(query, params);
    res.json({ success: true, earnings: result.rows });
  } catch (err) {
    serverError(res, err);
  }
});

// ✅ 플랫폼 수입 수정 (금액/건수/메모 — 날짜는 변경 안 함)
router.put('/earnings/:id', mustOwnEarning(), async (req, res) => {
  const { id } = req.params;
  const { amount, memo, delivery_count, earned_date } = req.body;
  const invalid = validateEarningInput(amount, delivery_count);
  if (invalid) return res.status(400).json({ error: invalid });
  // 날짜도 고칠 수 있게 한다. 배달은 하루에 여러 번 적어서 날짜 착오가 잦은데,
  // 전에는 날짜를 바꾸려면 지우고 다시 넣어야 했다.
  // earned_date 를 안 보내면 COALESCE 로 기존 값을 그대로 둔다.
  // 형식만 보면 2026-02-30 같은 없는 날짜가 통과한다 (v86)
  let dateValue = null;
  if (earned_date !== undefined && earned_date !== null && earned_date !== '') {
    const d = parseDateString(earned_date);
    if (!d.ok) return res.status(400).json({ message: d.message });
    dateValue = d.value;
  }
  const memoErr = checkMemo(memo);
  if (memoErr) return res.status(400).json({ message: memoErr });
  try {
    const result = await db.query(
      `UPDATE platform_earnings
       SET amount = $1, memo = $2, delivery_count = $3,
           earned_date = COALESCE($5::date, earned_date)
       WHERE id = $4 RETURNING *`,
      [
        Number(amount),
        memo || '',
        normalizeCount(delivery_count),
        id,
        dateValue,
      ]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: '기록을 찾을 수 없습니다' });
    }
    res.json({ success: true, earning: result.rows[0] });
  } catch (err) {
    console.error('earnings update error:', err);
    serverError(res, err);
  }
});

// ✅ 플랫폼 수입 삭제 (DB에서 실제 삭제)
router.delete('/earnings/:id', mustOwnEarning(), async (req, res) => {
  const { id } = req.params;
  try {
    await db.query(`DELETE FROM platform_earnings WHERE id = $1`, [id]);
    res.json({ success: true });
  } catch (err) {
    console.error('earnings delete error:', err);
    serverError(res, err);
  }
});

// ✅ 이번달 수입 합산 API
router.get('/income/monthly/:user_id', mustBeMe(), async (req, res) => {
  const { user_id } = req.params;
  const { year, month } = req.query;

  const y = year || new Date().getFullYear();
  const m = month || (new Date().getMonth() + 1);

  try {
    // 직접입력 알바처 수입
    const manualResult = await db.query(`
      SELECT 
        sc.id as contract_id,
        sc.workplace_name,
        sc.hourly_wage,
        COALESCE(SUM(
          (EXTRACT(EPOCH FROM (COALESCE(al.billable_clock_out, al.clock_out)
            - COALESCE(al.billable_clock_in, al.clock_in))) / 3600) - COALESCE(al.break_minutes, 0) / 60.0
        ), 0) as total_hours,
        ${SUM_PAID_AMOUNT} as total_earned
      FROM staff_contracts sc
      LEFT JOIN attendance_logs al 
        ON al.contract_id = sc.id
        AND EXTRACT(YEAR FROM (al.clock_in AT TIME ZONE 'Asia/Seoul')) = $2
        AND EXTRACT(MONTH FROM (al.clock_in AT TIME ZONE 'Asia/Seoul')) = $3
        AND al.clock_out IS NOT NULL
        AND al.status != 'rejected'
      WHERE sc.user_id = $1
        AND sc.workplace_type = 'manual'
      GROUP BY sc.id, sc.workplace_name, sc.hourly_wage
      -- 그만둔 사람도 **그 달 근무가 있으면** 보여준다 (v84)
      -- status='active' 만 보면, 12월 중순에 그만둔 사람의 12월 수입이
      -- 아직 못 받은 돈인데도 화면에서 사라진다. 다음 달이 되면 그 달
      -- 근무가 없어 자연히 빠진다. (sc.id 가 PK 라 HAVING 에서 sc.* 를 쓸 수 있다)
      HAVING sc.status = 'active' OR COUNT(al.id) > 0
    `, [user_id, y, m]);

    // 플랫폼 알바처 수입 (건수 합계 포함)
    const platformResult = await db.query(`
      SELECT 
        sc.id as contract_id,
        sc.workplace_name,
        COALESCE(SUM(pe.amount), 0) as total_amount,
        COALESCE(SUM(pe.delivery_count), 0) as total_count
      FROM staff_contracts sc
      LEFT JOIN platform_earnings pe
        ON pe.contract_id = sc.id
        AND EXTRACT(YEAR FROM pe.earned_date) = $2
        AND EXTRACT(MONTH FROM pe.earned_date) = $3
      WHERE sc.user_id = $1
        AND sc.workplace_type = 'platform'
      GROUP BY sc.id, sc.workplace_name
      -- 그만둔 사람도 **그 달 근무가 있으면** 보여준다 (v84)
      -- status='active' 만 보면, 12월 중순에 그만둔 사람의 12월 수입이
      -- 아직 못 받은 돈인데도 화면에서 사라진다. 다음 달이 되면 그 달
      -- 근무가 없어 자연히 빠진다. (sc.id 가 PK 라 HAVING 에서 sc.* 를 쓸 수 있다)
      HAVING sc.status = 'active' OR COUNT(pe.id) > 0
    `, [user_id, y, m]);

    // QR 알바처 수입 (workplaces JOIN으로 attendance_mode 포함)
    const qrResult = await db.query(`
      SELECT 
        sc.id as contract_id,
        sc.workplace_name,
        sc.hourly_wage,
        w.attendance_mode,
        COALESCE(SUM(
          (EXTRACT(EPOCH FROM (COALESCE(al.billable_clock_out, al.clock_out)
            - COALESCE(al.billable_clock_in, al.clock_in))) / 3600) - COALESCE(al.break_minutes, 0) / 60.0
        ), 0) as total_hours,
        ${SUM_PAID_AMOUNT} as total_earned
      FROM staff_contracts sc
      LEFT JOIN workplaces w ON sc.workplace_id = w.id
      LEFT JOIN attendance_logs al 
        ON al.contract_id = sc.id
        AND EXTRACT(YEAR FROM (al.clock_in AT TIME ZONE 'Asia/Seoul')) = $2
        AND EXTRACT(MONTH FROM (al.clock_in AT TIME ZONE 'Asia/Seoul')) = $3
        AND al.clock_out IS NOT NULL
        AND al.status = 'approved'
      WHERE sc.user_id = $1
        AND sc.workplace_type = 'qr'
      GROUP BY sc.id, sc.workplace_name, sc.hourly_wage, w.attendance_mode
      -- 그만둔 사람도 **그 달 근무가 있으면** 보여준다 (v84)
      -- status='active' 만 보면, 12월 중순에 그만둔 사람의 12월 수입이
      -- 아직 못 받은 돈인데도 화면에서 사라진다. 다음 달이 되면 그 달
      -- 근무가 없어 자연히 빠진다. (sc.id 가 PK 라 HAVING 에서 sc.* 를 쓸 수 있다)
      HAVING sc.status = 'active' OR COUNT(al.id) > 0
    `, [user_id, y, m]);

    // 직접입력 수입 계산
    let manualTotal = 0;
    const manualList = manualResult.rows.map(row => {
      const earned = Math.round(Number(row.total_earned) || 0);
      manualTotal += earned;
      return {
        contract_id: row.contract_id,
        workplace_name: row.workplace_name,
        hourly_wage: row.hourly_wage,
        total_hours: parseFloat(row.total_hours).toFixed(1),
        earned,
        type: 'manual'
      };
    });

    // 플랫폼 수입 계산 (건수 포함)
    let platformTotal = 0;
    const platformList = platformResult.rows.map(row => {
      const amount = parseInt(row.total_amount);
      platformTotal += amount;
      return {
        contract_id: row.contract_id,
        workplace_name: row.workplace_name,
        total_amount: amount,
        total_count: parseInt(row.total_count) || 0,
        type: 'platform'
      };
    });

    // QR 수입 계산 (attendance_mode 포함)
    let qrTotal = 0;
    const qrList = qrResult.rows.map(row => {
      const earned = Math.round(Number(row.total_earned) || 0);
      qrTotal += earned;
      return {
        contract_id: row.contract_id,
        workplace_name: row.workplace_name,
        hourly_wage: row.hourly_wage,
        total_hours: parseFloat(row.total_hours).toFixed(1),
        earned,
        type: 'qr',
        attendance_mode: row.attendance_mode || 'qr'
      };
    });

    const grossTotal = manualTotal + platformTotal + qrTotal;
    const taxAmount = calcTax(grossTotal);
    const netTotal = grossTotal - taxAmount;

    res.json({
      success: true,
      year: parseInt(y),
      month: parseInt(m),
      manual: manualList,
      platform: platformList,
      qr: qrList,
      summary: {
        gross_total: grossTotal,
        tax_amount: taxAmount,
        net_total: netTotal
      }
    });
  } catch (err) {
    console.error(err);
    serverError(res, err);
  }
});

// =========================================================
// ✅ [v15] 급여내역 상세 API (급여내역 화면 pay.tsx 전용)
// GET /api/contract/income/detail/:user_id?year=&month=
// - 합계/알바처별은 /income/monthly 와 "완전히 동일한 계산식" 사용
//   → home 화면 금액과 100% 일치 (QR=approved, manual=non-rejected, 실제 clock 시간 기준)
// - 추가로 일별 출퇴근 상세(records) 함께 반환 (상세 기록 표시용)
// =========================================================
router.get('/income/detail/:user_id', mustBeMe(), async (req, res) => {
  const { user_id } = req.params;
  const { year, month } = req.query;

  const y = year || new Date().getFullYear();
  const m = month || (new Date().getMonth() + 1);

  try {
    // ---- 알바처별 합계 (monthly 와 동일 로직) ----
    const manualResult = await db.query(`
      SELECT 
        sc.id as contract_id, sc.workplace_name, sc.hourly_wage,
        COALESCE(SUM((EXTRACT(EPOCH FROM (COALESCE(al.billable_clock_out, al.clock_out)
            - COALESCE(al.billable_clock_in, al.clock_in))) / 3600) - COALESCE(al.break_minutes, 0) / 60.0), 0) as total_hours,
        ${SUM_PAID_AMOUNT} as total_earned
      FROM staff_contracts sc
      LEFT JOIN attendance_logs al 
        ON al.contract_id = sc.id
        AND EXTRACT(YEAR FROM (al.clock_in AT TIME ZONE 'Asia/Seoul')) = $2
        AND EXTRACT(MONTH FROM (al.clock_in AT TIME ZONE 'Asia/Seoul')) = $3
        AND al.clock_out IS NOT NULL
        AND al.status != 'rejected'
      WHERE sc.user_id = $1 AND sc.workplace_type = 'manual'
      GROUP BY sc.id, sc.workplace_name, sc.hourly_wage
      -- 그만둔 사람도 **그 달 근무가 있으면** 보여준다 (v84)
      -- status='active' 만 보면, 12월 중순에 그만둔 사람의 12월 수입이
      -- 아직 못 받은 돈인데도 화면에서 사라진다. 다음 달이 되면 그 달
      -- 근무가 없어 자연히 빠진다. (sc.id 가 PK 라 HAVING 에서 sc.* 를 쓸 수 있다)
      HAVING sc.status = 'active' OR COUNT(al.id) > 0
    `, [user_id, y, m]);

    const platformResult = await db.query(`
      SELECT 
        sc.id as contract_id, sc.workplace_name,
        COALESCE(SUM(pe.amount), 0) as total_amount,
        COALESCE(SUM(pe.delivery_count), 0) as total_count
      FROM staff_contracts sc
      LEFT JOIN platform_earnings pe
        ON pe.contract_id = sc.id
        AND EXTRACT(YEAR FROM pe.earned_date) = $2
        AND EXTRACT(MONTH FROM pe.earned_date) = $3
      WHERE sc.user_id = $1 AND sc.workplace_type = 'platform'
      GROUP BY sc.id, sc.workplace_name
      -- 그만둔 사람도 **그 달 근무가 있으면** 보여준다 (v84)
      -- status='active' 만 보면, 12월 중순에 그만둔 사람의 12월 수입이
      -- 아직 못 받은 돈인데도 화면에서 사라진다. 다음 달이 되면 그 달
      -- 근무가 없어 자연히 빠진다. (sc.id 가 PK 라 HAVING 에서 sc.* 를 쓸 수 있다)
      HAVING sc.status = 'active' OR COUNT(pe.id) > 0
    `, [user_id, y, m]);

    const qrResult = await db.query(`
      SELECT 
        sc.id as contract_id, sc.workplace_name, sc.hourly_wage,
        COALESCE(SUM((EXTRACT(EPOCH FROM (COALESCE(al.billable_clock_out, al.clock_out)
            - COALESCE(al.billable_clock_in, al.clock_in))) / 3600) - COALESCE(al.break_minutes, 0) / 60.0), 0) as total_hours,
        ${SUM_PAID_AMOUNT} as total_earned
      FROM staff_contracts sc
      LEFT JOIN attendance_logs al 
        ON al.contract_id = sc.id
        AND EXTRACT(YEAR FROM (al.clock_in AT TIME ZONE 'Asia/Seoul')) = $2
        AND EXTRACT(MONTH FROM (al.clock_in AT TIME ZONE 'Asia/Seoul')) = $3
        AND al.clock_out IS NOT NULL
        AND al.status = 'approved'
      WHERE sc.user_id = $1 AND sc.workplace_type = 'qr'
      GROUP BY sc.id, sc.workplace_name, sc.hourly_wage
      -- 그만둔 사람도 **그 달 근무가 있으면** 보여준다 (v84)
      -- status='active' 만 보면, 12월 중순에 그만둔 사람의 12월 수입이
      -- 아직 못 받은 돈인데도 화면에서 사라진다. 다음 달이 되면 그 달
      -- 근무가 없어 자연히 빠진다. (sc.id 가 PK 라 HAVING 에서 sc.* 를 쓸 수 있다)
      HAVING sc.status = 'active' OR COUNT(al.id) > 0
    `, [user_id, y, m]);

    let manualTotal = 0;
    const manualList = manualResult.rows.map(row => {
      const earned = Math.round(Number(row.total_earned) || 0);
      manualTotal += earned;
      return {
        contract_id: row.contract_id,
        workplace_name: row.workplace_name,
        hourly_wage: row.hourly_wage,
        total_hours: parseFloat(row.total_hours).toFixed(1),
        earned,
        type: 'manual'
      };
    });

    let platformTotal = 0;
    const platformList = platformResult.rows.map(row => {
      const amount = parseInt(row.total_amount);
      platformTotal += amount;
      return {
        contract_id: row.contract_id,
        workplace_name: row.workplace_name,
        total_amount: amount,
        total_count: parseInt(row.total_count) || 0,
        type: 'platform'
      };
    });

    let qrTotal = 0;
    const qrList = qrResult.rows.map(row => {
      const earned = Math.round(Number(row.total_earned) || 0);
      qrTotal += earned;
      return {
        contract_id: row.contract_id,
        workplace_name: row.workplace_name,
        hourly_wage: row.hourly_wage,
        total_hours: parseFloat(row.total_hours).toFixed(1),
        earned,
        type: 'qr'
      };
    });

    const grossTotal = manualTotal + platformTotal + qrTotal;
    const taxAmount = calcTax(grossTotal);
    const netTotal = grossTotal - taxAmount;

    // ---- 일별 상세 기록 (QR + 직접입력 출퇴근) ----
    //  monthly 합계와 동일한 status/시간 기준 사용
    const recordsResult = await db.query(`
      SELECT
        al.id,
        al.clock_in,
        al.clock_out,
        sc.workplace_name,
        sc.workplace_type AS type,
        ${LOG_WAGE} AS hourly_wage,
        (EXTRACT(EPOCH FROM (COALESCE(al.billable_clock_out, al.clock_out)
            - COALESCE(al.billable_clock_in, al.clock_in))) / 3600) - COALESCE(al.break_minutes, 0) / 60.0 AS hours
      FROM attendance_logs al
      JOIN staff_contracts sc ON al.contract_id = sc.id
      -- 그만둔 사람의 기록도 보여준다 (v84). al 이 INNER JOIN 이라
      -- 그 달 기록이 있는 것만 나오므로 상태 조건이 따로 필요 없다
      WHERE sc.user_id = $1
        AND sc.workplace_type IN ('qr', 'manual')
        AND al.clock_out IS NOT NULL
        AND EXTRACT(YEAR FROM (al.clock_in AT TIME ZONE 'Asia/Seoul')) = $2
        AND EXTRACT(MONTH FROM (al.clock_in AT TIME ZONE 'Asia/Seoul')) = $3
        AND (
          (sc.workplace_type = 'qr' AND al.status = 'approved')
          OR (sc.workplace_type = 'manual' AND al.status != 'rejected')
        )
      ORDER BY al.clock_in DESC
    `, [user_id, y, m]);

    const records = recordsResult.rows.map(r => {
      const hours = Math.max(0, parseFloat(r.hours) || 0);
      const wage = parseInt(r.hourly_wage, 10) || 0;
      return {
        id: r.id,
        workplace_name: r.workplace_name,
        type: r.type,
        hourly_wage: wage,
        hours: Math.round(hours * 100) / 100,
        pay: Math.round(wage * hours),
        clock_in: r.clock_in,
        clock_out: r.clock_out,
      };
    });

    res.json({
      success: true,
      year: parseInt(y),
      month: parseInt(m),
      manual: manualList,
      platform: platformList,
      qr: qrList,
      records,
      summary: {
        gross_total: grossTotal,
        tax_amount: taxAmount,
        net_total: netTotal
      }
    });
  } catch (err) {
    console.error('income detail error:', err);
    serverError(res, err);
  }
});

// ⚠️ POST / (근로계약 생성) 는 지웠다 (v53).
//    mustOwnWorkplace() 는 "내 매장인가" 만 보고 **본문의 user_id 를
//    검증하지 않아서, 사장님 토큰으로 아무 사람이나 자기 매장 알바생으로
//    등록할 수 있었다** (v40 contract-doc/send 와 같은 구멍).
//    알바생은 QR 로 연결된다 — 사장님 화면의 "+ 초대" 도 QR 화면으로
//    보낼 뿐이고, 앱은 이 라우트를 어디서도 부르지 않았다.

router.get('/worker/:user_id', mustBeMe(), async (req, res) => {
  try {
    const result = await db.query(
      `SELECT sc.*, w.name as workplace_name FROM staff_contracts sc
       LEFT JOIN workplaces w ON sc.workplace_id = w.id
       WHERE sc.user_id = $1`,
      [req.params.user_id]
    );
    res.json(result.rows);
  } catch (err) {
    serverError(res, err);
  }
});

router.get('/owner/:workplace_id', mustOwnWorkplace(), async (req, res) => {
  try {
    const result = await db.query(
      `SELECT sc.*, u.name as worker_name FROM staff_contracts sc
       JOIN users u ON sc.user_id = u.id
       WHERE sc.workplace_id = $1`,
      [req.params.workplace_id]
    );
    res.json(result.rows);
  } catch (err) {
    serverError(res, err);
  }
});


// ✅ 알바처 수정 (시급 / 이름 — 온 필드만 업데이트)
router.put('/workplace/:contract_id', mustTouchContract(), async (req, res) => {
  const { contract_id } = req.params;
  const { hourly_wage, workplace_name } = req.body;
  try {
    const fields = [];
    const values = [];
    let i = 1;

    if (hourly_wage !== undefined) {
      // 🔒 시급은 사장님이 정한다. 이 라우트는 알바생이 **직접입력
      //    알바처**(사장님이 없어 본인이 조건을 적는 곳)를 고치려고
      //    쓰는 것이고, 앱도 `type === "manual"` 일 때만 시급 수정을
      //    보여준다. 하지만 서버는 `mustTouchContract()` 라 알바생도
      //    통과하므로 **사장님이 있는 일자리의 시급까지 바꿀 수 있었다.**
      const party = await db.query(
        `SELECT b.owner_id
           FROM staff_contracts sc
           LEFT JOIN workplaces w ON sc.workplace_id = w.id
           LEFT JOIN businesses b ON w.business_id = b.id
          WHERE sc.id = $1`,
        [contract_id]
      );
      const ownerId = party.rows[0] ? party.rows[0].owner_id : null;
      if (ownerId !== null && (!req.me || req.me.id !== ownerId)) {
        return res.status(403).json({
          error: 'FORBIDDEN',
          message: '시급은 사장님이 정해요. 사장님께 말씀해 주세요.',
        });
      }
      const wage = parseHourlyWage(hourly_wage);
      if (!wage.ok) return res.status(400).json({ success: false, message: wage.message });
      fields.push(`hourly_wage = $${i++}`);
      values.push(wage.value);
    }
    if (workplace_name !== undefined) {
      const wpName = parseWorkplaceName(workplace_name);
      if (!wpName.ok) return res.status(400).json({ success: false, message: wpName.message });
      fields.push(`workplace_name = $${i++}`);
      values.push(wpName.value);
    }

    if (fields.length === 0) {
      return res.status(400).json({ error: '수정할 내용이 없습니다' });
    }

    values.push(contract_id);
    await db.query(
      `UPDATE staff_contracts SET ${fields.join(', ')} WHERE id = $${i}`,
      values
    );
    res.json({ success: true });
  } catch (err) {
    serverError(res, err);
  }
});


// ✅ 항상 맨 마지막에!
module.exports = router;
// server/routes/attendance.js
const express = require('express');
const router = express.Router();
const { serverError } = require('../utils/serverError');
const { calcTax } = require("../utils/tax");
const { mustApproveAttendance, mustBeMe, mustOwnBusiness, mustTouchAttendance, mustTouchContract } = require('../utils/ownership');
const db = require('../db');
const { sendPushToUser } = require('../utils/push');
const { kstToday, nextDay } = require('../utils/kst');
const { isPayslipSent, payslipSentMessage } = require('../utils/payrollLock');
const { parseDateString, parseTimeString, parseBreakMinutes } = require('../utils/validate');

// =========================================================
// 🆕 [v10] shift_id로 예정 시간 가져오기
// =========================================================
async function getScheduledTimes(contract_id, date) {
  try {
    const result = await db.query(`
      SELECT ws.start_time, ws.end_time
      FROM staff_contracts sc
      LEFT JOIN workplace_shifts ws ON sc.shift_id = ws.id
      WHERE sc.id = $1
    `, [contract_id]);

    if (result.rows.length === 0 || !result.rows[0].start_time) {
      return { scheduled_in: null, scheduled_out: null };
    }

    const { start_time, end_time } = result.rows[0];

    // 🌙 자정을 넘는 시간대(22:00~02:00)는 끝나는 날이 다음 날이다 (v75)
    //
    //    전에는 받은 날짜 하나를 양쪽에 그대로 붙였다. 그러면 야간
    //    시간대의 scheduled_out 이 scheduled_in 보다 20시간 빨라져서,
    //    정시에 퇴근해도 calculateBillable 이 "연장근무" 로 판정했다.
    //    지각·조퇴 판정도 같이 틀어진다 — 임금이 걸린 숫자들이다.
    const scheduled_in = `${date}T${start_time}+09:00`;
    const sameDayOut = `${date}T${end_time}+09:00`;
    const crossesMidnight = new Date(sameDayOut) <= new Date(scheduled_in);

    return {
      scheduled_in,
      scheduled_out: crossesMidnight
        ? `${nextDay(date)}T${end_time}+09:00`
        : sameDayOut,
    };
  } catch (err) {
    console.error('getScheduledTimes error:', err);
    return { scheduled_in: null, scheduled_out: null };
  }
}

// =========================================================
// 🆕 [v10] 자동 판정 규칙으로 billable 시간 계산
// =========================================================
function calculateBillable(actual_in, actual_out, scheduled_in, scheduled_out) {
  const result = {
    billable_in: actual_in,
    billable_out: actual_out,
    is_late: false,
    is_early_leave: false,
    is_overtime: false,
  };

  if (!scheduled_in || !scheduled_out) {
    return result;
  }

  if (actual_in) {
    const actualInTime = new Date(actual_in).getTime();
    const scheduledInTime = new Date(scheduled_in).getTime();
    const diffIn = actualInTime - scheduledInTime;

    if (diffIn <= 0) {
      result.billable_in = scheduled_in;
    } else {
      result.billable_in = actual_in;
      result.is_late = true;
    }
  }

  if (actual_out) {
    const actualOutTime = new Date(actual_out).getTime();
    const scheduledOutTime = new Date(scheduled_out).getTime();
    const diffOut = actualOutTime - scheduledOutTime;

    if (diffOut > 0) {
      result.billable_out = scheduled_out;
      result.is_overtime = true;
    } else if (diffOut < 0) {
      result.billable_out = actual_out;
      result.is_early_leave = true;
    } else {
      result.billable_out = scheduled_out;
    }
  }

  // 🔴 billable 이 뒤집히면 급여가 음수가 된다 (v72)
  //
  //    위 두 규칙은 따로 보면 맞는데 겹치면 역전한다:
  //    일찍 오면 billable_in 을 시프트 시작으로 **올리고**,
  //    일찍 가면 billable_out 을 실제 퇴근으로 **내린다**.
  //    시프트 10:00~15:00 에 08:00 출근 09:00 퇴근이면
  //    billable 이 10:00 ~ 09:00 — 마이너스 1시간이다.
  //
  //    payroll.js 는 Math.max(0, ...) 로 가려 주지만 사장님
  //    대시보드는 안 가려서 이번 달 급여가 통째로 음수가 됐다
  //    (54,180원 → -7,740원 을 실제로 봤다). 음수 한 건이 다른
  //    사람의 정당한 급여까지 깎는다.
  //
  //    시프트가 시작하기 전에 일을 마쳤다면 그 시간대의 근무가
  //    아니다. 실제로 일한 시간을 그대로 인정한다.
  if (result.billable_in && result.billable_out) {
    const bIn = new Date(result.billable_in).getTime();
    const bOut = new Date(result.billable_out).getTime();
    if (bOut < bIn) {
      result.billable_in = actual_in;
      result.billable_out = actual_out;
    }
  }

  return result;
}

// =========================================================
// 🔔 [v11] attendance_log id로 사업자/알바생 정보 조회 (알림용)
// =========================================================
async function getAttendanceParties(attendance_id) {
  try {
    const result = await db.query(`
      SELECT 
        al.id AS attendance_id,
        al.contract_id,
        worker.id AS worker_id,
        worker.name AS worker_name,
        owner.id AS owner_id,
        w.name AS workplace_name
      FROM attendance_logs al
      JOIN staff_contracts sc ON al.contract_id = sc.id
      JOIN users worker ON sc.user_id = worker.id
      JOIN workplaces w ON sc.workplace_id = w.id
      JOIN businesses b ON w.business_id = b.id
      JOIN users owner ON b.owner_id = owner.id
      WHERE al.id = $1
    `, [attendance_id]);

    return result.rows[0] || null;
  } catch (err) {
    console.error('getAttendanceParties error:', err);
    return null;
  }
}

/**
 * QR 출근의 증거를 확인하고 저장할 status 를 정한다.
 *
 *  - 사장님이 없는 일자리(직접입력·플랫폼, workplace_id 가 NULL):
 *    QR 자체가 없다. 본인 기록이라 본인이 곧 승인자다 (v24 의 그 구분)
 *  - QR 출근: 그 매장의 qr_code 와 맞아야 approved. 틀리면 거부한다 —
 *    pending 으로 넘기면 "QR 을 찍었는데 승인 대기" 가 돼서 왜 그런지
 *    알 수 없다. 틀렸다고 말해 주는 쪽이 낫다
 *  - 그 밖(method 가 qr 이 아님): 수동 입력은 save-day 로 가야 한다.
 *    이 길로 들어오면 **승인 대기**로 둔다. 승인 없이 급여에 들어가는
 *    경로를 하나도 남기지 않기 위해서다
 */
async function resolveCheckinStatus(contract_id, method, qr_code) {
  const r = await db.query(
    `SELECT w.id AS workplace_id, w.qr_code
       FROM staff_contracts sc
       LEFT JOIN workplaces w ON sc.workplace_id = w.id
      WHERE sc.id = $1`,
    [contract_id]
  );
  const row = r.rows[0];
  if (!row || row.workplace_id === null) return { status: 'approved' };

  if (method !== 'qr') return { status: 'pending' };

  if (!qr_code || qr_code !== row.qr_code) {
    return { error: '이 일하는 곳의 QR 코드가 아니에요. 매장에 붙은 QR 을 찍어 주세요.' };
  }
  return { status: 'approved' };
}

// ✅ 출근 체크
router.post('/checkin', mustTouchContract(), async (req, res) => {
  const { contract_id, method, clock_in, qr_code } = req.body;
  try {
    const clockInTime = clock_in || new Date().toISOString();
    // ⚠️ KST 기준이어야 한다. 서버가 UTC 라 한국 시간 00:00~09:00 에는
    //    날짜가 하루 어긋났다 — 중복 검사도, 아래 getScheduledTimes 의
    //    요일 판정(지각·연장의 기준)도 함께 틀어진다 (v57)
    const today = kstToday();

    // 🔒 QR 출근은 "매장에 있다는 증거" 라 바로 승인된다. 그 증거를
    //    **서버가 확인해야** 한다.
    //
    // ⚠️ 전에는 status 가 하드코딩 'approved' 이고 method 를 본문에서
    //    받기만 했다. 앱도 스캔한 값을 보지 않아서 **아무 QR 이나 찍으면
    //    출근이 됐고**, 토큰만 있으면 QR 없이도 만들 수 있었다.
    //    출근만으로는 급여에 안 잡히지만 퇴근을 찍으면 들어간다.
    //
    //    매장 qr_code 는 crypto.randomBytes(16) 이라 추측할 수 없다.
    //    이미 /qr/workplace/connect 가 쓰는 그 대조를 여기서도 한다.
    const checkinStatus = await resolveCheckinStatus(contract_id, method, qr_code);
    if (checkinStatus.error) {
      return res.status(400).json({ error: 'BAD_QR', message: checkinStatus.error });
    }

    const existing = await db.query(
      `SELECT id FROM attendance_logs 
       WHERE contract_id = $1
         AND (clock_in AT TIME ZONE 'Asia/Seoul')::date = $2::date
         AND clock_out IS NULL`,
      [contract_id, today]
    );

    if (existing.rows.length > 0) {
      return res.json({ success: true, id: existing.rows[0].id, message: '이미 출근 기록이 있어요' });
    }

    const { scheduled_in, scheduled_out } = await getScheduledTimes(contract_id, today);
    const billable = calculateBillable(clockInTime, null, scheduled_in, scheduled_out);

    const result = await db.query(
      `INSERT INTO attendance_logs 
        (contract_id, clock_in, method, status, 
         scheduled_clock_in, scheduled_clock_out,
         billable_clock_in, is_late)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) 
       RETURNING *`,
      [contract_id, clockInTime, method || 'manual', checkinStatus.status,
       scheduled_in, scheduled_out, 
       billable.billable_in, billable.is_late]
    );

    const saved = result.rows[0];

    if (saved.status === 'pending') {
      const parties = await getAttendanceParties(saved.id);
      if (parties && parties.owner_id) {
        await sendPushToUser(db, parties.owner_id, {
          title: `🔴 ${parties.worker_name}님 출근 승인 요청`,
          body: `${parties.workplace_name}에서 출근 요청이 왔어요`,
          data: {
            type: 'checkin_request',
            attendance_id: saved.id,
            screen: 'owner/approve',
          },
        });
      }
    }

    res.json({ success: true, ...saved });
  } catch (err) {
    console.error('checkin error:', err);
    serverError(res, err);
  }
});

// ✅ 퇴근 체크
router.put('/checkout/:id', mustTouchAttendance(), async (req, res) => {
  const { clock_out, clock_out_time, status, method, qr_code } = req.body;
  try {
    let clockOutTime;
    if (clock_out_time) {
      // ⚠️ KST 로 구해야 한다. UTC 로 뽑으면 한국 시간 새벽에 퇴근을
      //    입력할 때 **날짜가 전날로 붙어 출근보다 빠른 기록**이 된다 (v57)
      const today = kstToday();
      clockOutTime = `${today}T${clock_out_time}:00+09:00`;
    } else {
      clockOutTime = clock_out || new Date().toISOString();
    }

    const logResult = await db.query(
      `SELECT contract_id, clock_in, scheduled_clock_in, scheduled_clock_out,
              EXTRACT(YEAR  FROM clock_in AT TIME ZONE 'Asia/Seoul')::int AS kst_year,
              EXTRACT(MONTH FROM clock_in AT TIME ZONE 'Asia/Seoul')::int AS kst_month
       FROM attendance_logs WHERE id = $1`,
      [req.params.id]
    );

    if (logResult.rows.length === 0) {
      return res.status(404).json({ error: 'NOT_FOUND', message: '이미 지워진 기록이에요' });
    }

    const log = logResult.rows[0];

    // 급여명세서가 나간 달은 퇴근도 찍을 수 없다. 미퇴근 기록은 급여에
    // 안 잡히지만(퇴근 있는 기록만 반영) 퇴근을 찍으면 금액이 새로
    // 생겨 보낸 명세서와 어긋난다 (v60)
    if (await isPayslipSent(db, log.contract_id, log.kst_year, log.kst_month)) {
      return res.status(400).json({
        success: false,
        error: 'PAYSLIP_SENT',
        message: payslipSentMessage(log.kst_month, '바꿀'),
      });
    }

    // 🔒 퇴근이 출근보다 빠른 기록은 만들지 않는다 (v75)
    //    실시간 퇴근은 자정을 넘겨도 kstToday() 가 다음 날을 주므로
    //    정상 경로는 그대로 통과한다. 여기서 걸리는 것은 값이 이상한 때다.
    if (new Date(clockOutTime) < new Date(log.clock_in)) {
      return res.status(400).json({
        error: "BAD_INPUT",
        message: "퇴근 시간이 출근 시간보다 빨라요. 시간을 다시 확인해 주세요.",
      });
    }

    const billable = calculateBillable(
      log.clock_in, clockOutTime,
      log.scheduled_clock_in, log.scheduled_clock_out
    );

    // 🔒 누가 status 를 정하는가 — save-day 와 같은 규칙이다.
    //
    // ⚠️ 전에는 본문의 status 를 그대로 썼다. 그래서 알바생이 **승인 대기
    //    중인 출근에 퇴근을 찍으면서 `status: 'approved'` 를 같이 보내면
    //    승인된 근무가 그대로 완성됐다.** 퇴근까지 있는 승인된 기록은
    //    급여에 바로 들어간다.
    const ctx = await db.query(
      `SELECT b.owner_id, w.id AS workplace_id, w.qr_code
         FROM attendance_logs al
         JOIN staff_contracts sc ON al.contract_id = sc.id
         LEFT JOIN workplaces w ON sc.workplace_id = w.id
         LEFT JOIN businesses b ON w.business_id = b.id
        WHERE al.id = $1`,
      [req.params.id]
    );
    const ctxRow = ctx.rows[0] || {};
    const askedByOwner =
      ctxRow.owner_id != null && req.me && req.me.id === ctxRow.owner_id;

    let finalStatus; // undefined 면 status 를 건드리지 않는다
    if (ctxRow.workplace_id == null || askedByOwner) {
      // 사장님이 없는 일자리는 본인이 곧 승인자이고, 사장님은 본문대로 (v24)
      finalStatus = status;
    } else if (method === 'qr') {
      if (!qr_code || qr_code !== ctxRow.qr_code) {
        return res.status(400).json({
          error: 'BAD_QR',
          message: '이 일하는 곳의 QR 코드가 아니에요. 매장에 붙은 QR 을 찍어 주세요.',
        });
      }
      finalStatus = undefined; // QR 퇴근은 출근 때 정해진 상태를 그대로 둔다
    } else {
      finalStatus = 'pending'; // 수동 퇴근은 승인이 필요하다
    }

    let result;
    if (finalStatus) {
      result = await db.query(
        `UPDATE attendance_logs 
         SET clock_out = $1, billable_clock_in = $2, billable_clock_out = $3, 
             status = $4, is_late = $5, is_early_leave = $6, is_overtime = $7
         WHERE id = $8 RETURNING *`,
        [clockOutTime, billable.billable_in, billable.billable_out, 
         finalStatus, billable.is_late, billable.is_early_leave, billable.is_overtime,
         req.params.id]
      );
    } else {
      result = await db.query(
        `UPDATE attendance_logs 
         SET clock_out = $1, billable_clock_in = $2, billable_clock_out = $3,
             is_late = $4, is_early_leave = $5, is_overtime = $6
         WHERE id = $7 RETURNING *`,
        [clockOutTime, billable.billable_in, billable.billable_out, 
         billable.is_late, billable.is_early_leave, billable.is_overtime,
         req.params.id]
      );
    }

    const saved = result.rows[0];

    if (saved.status === 'pending') {
      const parties = await getAttendanceParties(saved.id);
      if (parties && parties.owner_id) {
        await sendPushToUser(db, parties.owner_id, {
          title: `🔴 ${parties.worker_name}님 퇴근 승인 요청`,
          body: `${parties.workplace_name}에서 퇴근 요청이 왔어요`,
          data: {
            type: 'checkout_request',
            attendance_id: saved.id,
            screen: 'owner/approve',
          },
        });
      }
    }

    res.json({ success: true, ...saved });
  } catch (err) {
    console.error('checkout error:', err);
    serverError(res, err);
  }
});

// ✅ 출퇴근 기록 조회 (year·month 쿼리로 달 지정, 없으면 이번달)
router.get('/:contract_id', mustTouchContract(), async (req, res) => {
  try {
    const now = new Date();
    const year = Number(req.query.year) || now.getFullYear();
    const month = Number(req.query.month) || now.getMonth() + 1;

    if (month < 1 || month > 12) {
      return res.status(400).json({ error: '월은 1~12 사이여야 합니다' });
    }

    const result = await db.query(
      `SELECT * FROM attendance_logs 
       WHERE contract_id = $1
         AND EXTRACT(YEAR FROM (clock_in AT TIME ZONE 'Asia/Seoul')) = $2
         AND EXTRACT(MONTH FROM (clock_in AT TIME ZONE 'Asia/Seoul')) = $3
       ORDER BY clock_in ASC`,
      [req.params.contract_id, year, month]
    );
    res.json(result.rows);
  } catch (err) {
    console.error('getLogs error:', err);
    serverError(res, err);
  }
});

// ✅ 수동 출퇴근 승인/거절 (v10: 시간 결정 옵션 추가)
router.put('/approve/:id', mustApproveAttendance(), async (req, res) => {
  const { status, clock_in_decision, clock_out_decision } = req.body;
  try {
    const logResult = await db.query(
      `SELECT contract_id, clock_in, clock_out,
              scheduled_clock_in, scheduled_clock_out,
              billable_clock_in, billable_clock_out,
              is_late, is_early_leave, is_overtime,
              EXTRACT(YEAR  FROM clock_in AT TIME ZONE 'Asia/Seoul')::int AS kst_year,
              EXTRACT(MONTH FROM clock_in AT TIME ZONE 'Asia/Seoul')::int AS kst_month
       FROM attendance_logs WHERE id = $1`,
      [req.params.id]
    );

    if (logResult.rows.length === 0) {
      return res.status(404).json({ error: 'NOT_FOUND', message: '이미 지워진 기록이에요' });
    }

    const log = logResult.rows[0];

    // 급여명세서가 나간 달은 승인도 막는다 — 승인하면 그 달 금액이
    // 늘어나 보낸 명세서와 어긋난다 (v36 은 삭제만 막았다)
    if (await isPayslipSent(db, log.contract_id, log.kst_year, log.kst_month)) {
      return res.status(400).json({
        success: false,
        error: 'PAYSLIP_SENT',
        message: payslipSentMessage(log.kst_month, '승인할'),
      });
    }

    let billableIn = log.billable_clock_in;
    let billableOut = log.billable_clock_out;

    if (clock_in_decision === 'scheduled' && log.scheduled_clock_in) {
      billableIn = log.scheduled_clock_in;
    } else if (clock_in_decision === 'actual') {
      billableIn = log.clock_in;
    }

    if (clock_out_decision === 'scheduled' && log.scheduled_clock_out) {
      billableOut = log.scheduled_clock_out;
    } else if (clock_out_decision === 'actual') {
      billableOut = log.clock_out;
    }

    const result = await db.query(
      `UPDATE attendance_logs 
       SET status = $1, 
           billable_clock_in = $2, 
           billable_clock_out = $3 
       WHERE id = $4 
       RETURNING *`,
      [status, billableIn, billableOut, req.params.id]
    );

    const saved = result.rows[0];

    const parties = await getAttendanceParties(saved.id);
    if (parties && parties.worker_id) {
      const isCheckout = !!saved.clock_out;
      const action = isCheckout ? '퇴근' : '출근';

      if (status === 'approved') {
        await sendPushToUser(db, parties.worker_id, {
          title: `✅ ${action} 승인됐어요`,
          body: `${parties.workplace_name}의 ${action} 요청이 승인됐어요`,
          data: {
            type: 'attendance_approved',
            attendance_id: saved.id,
            contract_id: saved.contract_id,
            // 알림을 눌러 바로 들어갈 때 화면 제목이 비지 않도록 같이 보낸다
            workplace_name: parties.workplace_name,
            screen: 'worker/qr-checkin',
          },
        });
      } else if (status === 'rejected') {
        await sendPushToUser(db, parties.worker_id, {
          title: `❌ ${action} 요청이 거절됐어요`,
          body: `${parties.workplace_name}의 ${action} 요청이 거절됐어요`,
          data: {
            type: 'attendance_rejected',
            attendance_id: saved.id,
            contract_id: saved.contract_id,
            workplace_name: parties.workplace_name,
            screen: 'worker/qr-checkin',
          },
        });
      }
    }

    res.json({ success: true, ...saved });
  } catch (err) {
    console.error('approve error:', err);
    serverError(res, err);
  }
});

// ✅ 날짜+시간 지정 출퇴근 저장 (수동 출퇴근 요청도 여기로 옴)
router.post('/save-day', mustTouchContract(), async (req, res) => {
  const { contract_id, date, clock_in_time, clock_out_time, status, break_minutes } = req.body;
  try {
    if (!clock_in_time) {
      return res.status(400).json({ error: 'BAD_INPUT', message: '출근 시간을 입력해 주세요.' });
    }

    // 휴게시간 (v78). 전에는 앱이 화면에서만 빼고 서버엔 안 보냈다.
    const brk = parseBreakMinutes(break_minutes);
    if (brk === null) {
      return res.status(400).json({
        error: 'BAD_INPUT',
        message: '휴게시간은 0분부터 24시간까지 넣을 수 있어요.',
      });
    }

    // ⚠️ date·시각은 아래에서 문자열로 이어 붙여 timestamptz 가 된다.
    //    형식이 틀리면 DB 가 거부하고 앱에는 이유 없는 500 만 간다 (v57)
    const d = parseDateString(date);
    if (!d.ok) return res.status(400).json({ error: 'BAD_INPUT', message: d.message });
    const ci = parseTimeString(clock_in_time);
    if (!ci.ok) return res.status(400).json({ error: 'BAD_INPUT', message: ci.message });
    if (clock_out_time) {
      const co = parseTimeString(clock_out_time);
      if (!co.ok) return res.status(400).json({ error: 'BAD_INPUT', message: co.message });
    }

    // 🔒 급여명세서가 나간 달은 바꿀 수 없다.
    //
    // ⚠️ v36 은 **삭제**만 막았다. 그런데 save-day 는 같은 날짜가 있으면
    //    덮어쓰므로, 지우는 대신 10:00~15:00 을 10:00~10:01 로 바꾸면
    //    **삭제 금지를 그대로 우회**할 수 있었다. 새 날짜를 넣어 금액을
    //    늘리는 것도 같은 문제다 (v60)
    //
    // date 는 바로 위에서 형식을 검증한 KST 날짜다 (v57)
    const [lockY, lockM] = [Number(date.slice(0, 4)), Number(date.slice(5, 7))];
    if (await isPayslipSent(db, contract_id, lockY, lockM)) {
      return res.status(400).json({
        success: false,
        error: 'PAYSLIP_SENT',
        message: payslipSentMessage(lockM, '바꿀'),
      });
    }

    const clockIn = `${date}T${clock_in_time}:00+09:00`;

    // 🌙 자정을 넘긴 근무는 퇴근이 다음 날이다 (v75)
    //
    // 🔴 전에는 퇴근도 같은 날짜에 붙였다. 22:00 출근 02:00 퇴근을
    //    저장하면 clock_out 이 clock_in 보다 **20시간 빠른** 기록이
    //    되고, 그 음수가 집계를 타고 번졌다 — 실제로 알바생 홈
    //    -14.8시간, 사장님 대시보드 **-152,220원**(그 달 급여 전체가
    //    음수)을 봤다. 급여 탭은 Math.max(0,...) 로 가려 0원이 떴는데,
    //    4시간 일하고 0원이라 그것도 틀린 값이다.
    //
    //    편의점·술집 야간은 흔한 근무 형태라 특수한 경우가 아니다.
    let clockOut = clock_out_time ? `${date}T${clock_out_time}:00+09:00` : null;
    if (clockOut && new Date(clockOut) < new Date(clockIn)) {
      clockOut = `${nextDay(date)}T${clock_out_time}:00+09:00`;
    }

    // 🔒 어떤 경로로도 "퇴근이 출근보다 빠른" 기록은 만들지 않는다 (v75)
    //
    //    위에서 다음 날로 밀었는데도 뒤집혀 있다면 값 자체가 이상한
    //    것이다. 집계에서 Math.max(0, ...) 로 가리는 길도 있지만,
    //    그러면 4시간 일하고 0원이 조용히 뜬다 — 데이터가 깨졌다는
    //    사실만 숨겨진다. 입구에서 막고 이유를 알려 주는 쪽이 낫다.
    if (clockOut && new Date(clockOut) < new Date(clockIn)) {
      return res.status(400).json({
        error: "BAD_INPUT",
        message: "퇴근 시간이 출근 시간보다 빨라요. 시간을 다시 확인해 주세요.",
      });
    }

    // 휴게가 근무시간보다 길면 급여가 음수가 된다 (v78).
    // 위 역전 검사와 같은 이유로 입구에서 막는다.
    if (clockOut && brk > 0) {
      const workedMin = (new Date(clockOut) - new Date(clockIn)) / 60000;
      if (brk >= workedMin) {
        return res.status(400).json({
          error: "BAD_INPUT",
          message: "휴게시간이 근무시간보다 길어요. 시간을 다시 확인해 주세요.",
        });
      }
    }

    const { scheduled_in, scheduled_out } = await getScheduledTimes(contract_id, date);
    const billable = calculateBillable(clockIn, clockOut, scheduled_in, scheduled_out);

    // 🔒 누가 승인할 수 있는가.
    //
    // ⚠️ 전에는 `status || 'approved'` 였다. 그래서 **알바생이 status 를
    //    안 보내거나 'approved' 로 보내면 자기 근무가 그대로 승인됐다** —
    //    사장님 승인 절차를 통째로 건너뛰고 급여에 바로 반영된다.
    //    앱은 늘 'pending' 을 보내지만 **서버가 본문을 믿어서는 안 된다.**
    //    v24 에서 "이 데이터가 그 사람 것인지" 는 봤지만 "누가 승인할 수
    //    있는지" 는 안 봤다. v36 에서 지우는 쪽은 갈랐는데 만드는 쪽이 남았다.
    //
    //  - 사장님이 있는 일자리: 그 매장 사장이 부르면 본문대로, 알바생이면 pending
    //  - 사장님이 없는 일자리(직접입력·플랫폼, workplace_id 가 NULL):
    //    본인 기록이라 본인이 곧 승인자다 (v24 에서 정리한 그 구분)
    const partyRow = await db.query(
      `SELECT b.owner_id
         FROM staff_contracts sc
         LEFT JOIN workplaces w ON sc.workplace_id = w.id
         LEFT JOIN businesses b ON w.business_id = b.id
        WHERE sc.id = $1`,
      [contract_id]
    );
    const ownerId = partyRow.rows[0] ? partyRow.rows[0].owner_id : null;
    const askedByOwner = ownerId !== null && req.me && req.me.id === ownerId;
    const finalStatus =
      ownerId === null || askedByOwner ? (status || 'approved') : 'pending';

    const existing = await db.query(
      `SELECT id FROM attendance_logs WHERE contract_id = $1 AND (clock_in AT TIME ZONE 'Asia/Seoul')::date = $2`,
      [contract_id, date]
    );

    let result;
    if (existing.rows.length > 0) {
      result = await db.query(
        `UPDATE attendance_logs 
         SET clock_in = $1, clock_out = $2, status = $3,
             scheduled_clock_in = $4, scheduled_clock_out = $5,
             billable_clock_in = $6, billable_clock_out = $7,
             is_late = $8, is_early_leave = $9, is_overtime = $10,
             break_minutes = $11
         WHERE id = $12 RETURNING *`,
        [clockIn, clockOut, finalStatus,
         scheduled_in, scheduled_out,
         billable.billable_in, billable.billable_out,
         billable.is_late, billable.is_early_leave, billable.is_overtime,
         brk, existing.rows[0].id]
      );
    } else {
      result = await db.query(
        `INSERT INTO attendance_logs 
          (contract_id, clock_in, clock_out, method, status,
           scheduled_clock_in, scheduled_clock_out,
           billable_clock_in, billable_clock_out,
           is_late, is_early_leave, is_overtime, break_minutes)
         VALUES ($1, $2, $3, 'manual', $4, $5, $6, $7, $8, $9, $10, $11, $12) 
         RETURNING *`,
        [contract_id, clockIn, clockOut, finalStatus,
         scheduled_in, scheduled_out,
         billable.billable_in, billable.billable_out,
         billable.is_late, billable.is_early_leave, billable.is_overtime, brk]
      );
    }

    const saved = result.rows[0];

    // 🔔 [v11] 수동 입력 출퇴근이 'pending'으로 저장된 경우 사업자에게 알림
    if (saved.status === 'pending') {
      const parties = await getAttendanceParties(saved.id);
      if (parties && parties.owner_id) {
        const isCheckout = !!saved.clock_out;
        const title = isCheckout 
          ? `🔴 ${parties.worker_name}님 퇴근 승인 요청`
          : `🔴 ${parties.worker_name}님 출근 승인 요청`;
        const body = isCheckout
          ? `${parties.workplace_name}에서 퇴근 요청이 왔어요`
          : `${parties.workplace_name}에서 출근 요청이 왔어요`;

        await sendPushToUser(db, parties.owner_id, {
          title,
          body,
          data: {
            type: isCheckout ? 'checkout_request' : 'checkin_request',
            attendance_id: saved.id,
            screen: 'owner/approve',
          },
        });
      }
    }

    res.json({ success: true, log: saved });
  } catch (err) {
    console.error('save-day error:', err);
    serverError(res, err);
  }
});

// ✅ 승인 대기 + 처리 완료 출퇴근 목록 조회 (사업자용)
router.get('/pending/:business_id', mustOwnBusiness(), async (req, res) => {
  try {
    const { business_id } = req.params;

    const pendingResult = await db.query(`
      SELECT 
        al.id, al.contract_id, al.clock_in, al.clock_out,
        al.method, al.status, al.created_at,
        al.scheduled_clock_in, al.scheduled_clock_out,
        al.billable_clock_in, al.billable_clock_out,
        al.is_late, al.is_early_leave, al.is_overtime,
        u.name AS worker_name, u.phone AS worker_phone,
        w.name AS workplace_name, sc.hourly_wage,
        CASE 
          WHEN al.billable_clock_out IS NOT NULL 
          THEN EXTRACT(EPOCH FROM (al.billable_clock_out - al.billable_clock_in)) / 3600
          ELSE 0
        END AS hours_worked
      FROM attendance_logs al
      JOIN staff_contracts sc ON al.contract_id = sc.id
      JOIN users u ON sc.user_id = u.id
      JOIN workplaces w ON sc.workplace_id = w.id
      WHERE w.business_id = $1
        AND al.status = 'pending'
      ORDER BY al.created_at DESC
    `, [business_id]);

    const doneResult = await db.query(`
      SELECT 
        al.id, al.contract_id, al.clock_in, al.clock_out,
        al.method, al.status, al.created_at,
        al.scheduled_clock_in, al.scheduled_clock_out,
        al.billable_clock_in, al.billable_clock_out,
        al.is_late, al.is_early_leave, al.is_overtime,
        u.name AS worker_name, w.name AS workplace_name
      FROM attendance_logs al
      JOIN staff_contracts sc ON al.contract_id = sc.id
      JOIN users u ON sc.user_id = u.id
      JOIN workplaces w ON sc.workplace_id = w.id
      WHERE w.business_id = $1
        AND al.status IN ('approved', 'rejected')
        AND al.method = 'manual'
      ORDER BY al.created_at DESC
      LIMIT 10
    `, [business_id]);

    res.json({ 
      success: true, 
      pending: pendingResult.rows,
      done: doneResult.rows
    });
  } catch (err) {
    console.error('승인 목록 조회 에러:', err);
    serverError(res, err);
  }
});

// =========================================================
// 🆕 [v15] 알바생 급여내역 집계 (실데이터)
// GET /api/attendance/income/:user_id?period=day|week|month
// - 사업자 화면과 동일한 계산식: hours = (billable_out - billable_in)/3600, pay = round(hours * wage)
// - status='approved' & 퇴근(billable_clock_out)까지 찍힌 기록만 집계
// - 기간 필터는 한국시간(Asia/Seoul) 기준
// 반환: { total_pay, tax(3.3%), net_pay, workplaces[], records[] }
// =========================================================
router.get('/income/:user_id', mustBeMe(), async (req, res) => {
  try {
    const { user_id } = req.params;
    const period = ['day', 'week', 'month'].includes(req.query.period)
      ? req.query.period
      : 'month';

    // 기간 필터 (KST 기준) — billable_clock_in을 기준 날짜로 사용
    let periodFilter;
    if (period === 'day') {
      periodFilter = `(al.billable_clock_in AT TIME ZONE 'Asia/Seoul')::date
                      = (now() AT TIME ZONE 'Asia/Seoul')::date`;
    } else if (period === 'week') {
      periodFilter = `date_trunc('week', al.billable_clock_in AT TIME ZONE 'Asia/Seoul')
                      = date_trunc('week', now() AT TIME ZONE 'Asia/Seoul')`;
    } else {
      periodFilter = `date_trunc('month', al.billable_clock_in AT TIME ZONE 'Asia/Seoul')
                      = date_trunc('month', now() AT TIME ZONE 'Asia/Seoul')`;
    }

    const result = await db.query(`
      SELECT
        al.id,
        al.billable_clock_in,
        al.billable_clock_out,
        COALESCE(w.name, sc.workplace_name) AS workplace_name,
        sc.hourly_wage,
        CASE
          WHEN al.billable_clock_out IS NOT NULL AND al.billable_clock_in IS NOT NULL
          THEN EXTRACT(EPOCH FROM (al.billable_clock_out - al.billable_clock_in)) / 3600
          ELSE 0
        END AS hours
      FROM attendance_logs al
      JOIN staff_contracts sc ON al.contract_id = sc.id
      LEFT JOIN workplaces w ON sc.workplace_id = w.id
      WHERE sc.user_id = $1
        AND al.status = 'approved'
        AND al.billable_clock_out IS NOT NULL
        AND ${periodFilter}
      ORDER BY al.billable_clock_in DESC
    `, [user_id]);

    // 레코드별 급여 계산 + 일별 상세
    const records = result.rows.map((r) => {
      const hours = Math.max(0, parseFloat(r.hours) || 0);
      const wage = parseInt(r.hourly_wage, 10) || 0;
      const pay = Math.round(hours * wage);
      return {
        id: r.id,
        workplace_name: r.workplace_name || '알바처',
        hourly_wage: wage,
        hours: Math.round(hours * 100) / 100, // 소수 2자리
        pay,
        clock_in: r.billable_clock_in,
        clock_out: r.billable_clock_out,
      };
    });

    // 알바처별 합계
    const wpMap = {};
    for (const rec of records) {
      const key = rec.workplace_name;
      if (!wpMap[key]) {
        wpMap[key] = { name: key, hourly_wage: rec.hourly_wage, total_hours: 0, total_pay: 0 };
      }
      wpMap[key].total_hours += rec.hours;
      wpMap[key].total_pay += rec.pay;
      if (rec.hourly_wage) wpMap[key].hourly_wage = rec.hourly_wage; // 최근 시급
    }
    const workplaces = Object.values(wpMap)
      .map((w) => ({ ...w, total_hours: Math.round(w.total_hours * 10) / 10 }))
      .sort((a, b) => b.total_pay - a.total_pay);

    const total_pay = records.reduce((s, r) => s + r.pay, 0);
    const tax = calcTax(total_pay);
    const net_pay = total_pay - tax;

    res.json({
      success: true,
      period,
      total_pay,
      tax,
      net_pay,
      workplaces,
      records,
    });
  } catch (err) {
    console.error('income error:', err);
    serverError(res, err);
  }
});


/**
 * 출퇴근 기록 삭제
 *
 * 날짜를 잘못 골라 입력하면 save-day 로는 못 지운다(같은 날짜를 덮어쓸 뿐이고,
 * 사장님의 "거절" 은 승인 전에만 된다). 그래서 잘못 들어간 행이 영원히 남았다.
 *
 * 누가 지울 수 있나:
 *  - 사장님이 있는 일자리: 승인 전(pending/rejected)이면 알바생·사장님 둘 다,
 *    승인된 기록은 사장님만. 승인된 근무를 알바생이 혼자 없애면 임금 다툼이 된다
 *  - 사장님이 없는 일자리(직접입력·플랫폼, workplace_id NULL): 본인 기록이니 알바생이 전부
 *  - 급여명세서가 이미 나간 달은 누구도 못 지운다. 지우면 보낸 명세서와 숫자가 어긋난다
 */
router.delete('/:id', mustTouchAttendance(), async (req, res) => {
  const id = Number(req.params.id);
  try {
    const logQ = await db.query(
      `SELECT al.id, al.status, al.clock_in,
              sc.id AS contract_id, sc.user_id AS worker_id, sc.workplace_id,
              EXTRACT(YEAR  FROM (al.clock_in AT TIME ZONE 'Asia/Seoul'))::int AS kst_year,
              EXTRACT(MONTH FROM (al.clock_in AT TIME ZONE 'Asia/Seoul'))::int AS kst_month,
              EXTRACT(DAY   FROM (al.clock_in AT TIME ZONE 'Asia/Seoul'))::int AS kst_day
         FROM attendance_logs al
         JOIN staff_contracts sc ON al.contract_id = sc.id
        WHERE al.id = $1`,
      [id]
    );
    if (logQ.rows.length === 0) {
      return res.status(404).json({ success: false, message: '없는 기록이에요.' });
    }
    const log = logQ.rows[0];
    const iAmWorker = req.me && req.me.id === log.worker_id;
    const hasOwner = log.workplace_id !== null;

    // 승인된 기록은 사장님만 (사장님이 있는 일자리일 때)
    if (hasOwner && log.status === 'approved' && iAmWorker) {
      return res.status(403).json({
        success: false,
        message: '이미 승인된 근무는 사장님만 지울 수 있어요. 사장님께 말씀해 주세요.',
      });
    }

    // 급여명세서가 나간 달이면 막는다
    if (await isPayslipSent(db, log.contract_id, log.kst_year, log.kst_month)) {
      return res.status(400).json({
        success: false,
        message: payslipSentMessage(log.kst_month, '지울'),
      });
    }

    // 알림에 쓸 정보는 지우기 전에 모아 둔다 (행이 사라지면 못 찾는다)
    const parties = hasOwner && !iAmWorker ? await getAttendanceParties(id) : null;

    await db.query('DELETE FROM attendance_logs WHERE id = $1', [id]);

    // 사장님이 남의 근무를 지웠을 때만 알린다.
    // 급여에서 빠지는 일이라 모르고 넘어가면 나중에 임금 다툼이 된다.
    // (알바생이 자기 기록을 지우는 건 본인이 아는 일이라 알리지 않는다)
    if (parties && parties.worker_id) {
      const dateLabel = `${log.kst_month}.${log.kst_day}`;
      await sendPushToUser(db, parties.worker_id, {
        title: '🗑 출퇴근 기록이 삭제됐어요',
        body: `${parties.workplace_name}의 ${dateLabel} 기록을 사장님이 지웠어요`,
        data: {
          type: 'attendance_deleted',
          contract_id: log.contract_id,
          // 알림을 눌러 바로 들어갈 때 화면 제목이 비지 않도록 같이 보낸다
          workplace_name: parties.workplace_name,
          screen: 'worker/qr-checkin',
        },
      });
    }

    res.json({ success: true, deleted_id: id });
  } catch (err) {
    console.error('출퇴근 기록 삭제 error:', err);
    serverError(res, err);
  }
});

module.exports = router;
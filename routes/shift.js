// server/routes/shift.js
const express = require('express');
const router = express.Router();
const { serverError } = require('../utils/serverError');
const { mustOwnShift, mustOwnWorkplace } = require('../utils/ownership');
const db = require('../db');
const { parseShiftName, parseShiftTime, parseMaxWorkers } = require('../utils/validate');

// 생성·수정이 함께 쓴다 (v87).
// 전에는 검증이 없어 'abc'·'25:00'·이름 5,000자·max_workers 21억이
// 전부 DB 까지 가서 이유 없는 500 이 났고, -5 는 그대로 저장됐다.
// 시간대는 지각·연장 판정의 기준이라 임금이 걸린 값이다
function parseShiftInput({ name, start_time, end_time, max_workers }) {
  const n = parseShiftName(name);
  if (!n.ok) return n;
  const st = parseShiftTime(start_time);
  if (!st.ok) return { ok: false, message: '시작 ' + st.message };
  const et = parseShiftTime(end_time);
  if (!et.ok) return { ok: false, message: '종료 ' + et.message };
  const mw = parseMaxWorkers(max_workers);
  if (!mw.ok) return mw;
  return { ok: true, value: { name: n.value, start: st.value, end: et.value, max: mw.value } };
}

// ✅ 사업장의 시간대 목록 조회
// GET /api/shift/list/:workplace_id
router.get('/list/:workplace_id', mustOwnWorkplace(), async (req, res) => {
  try {
    const { workplace_id } = req.params;
    const result = await db.query(
      `SELECT * FROM workplace_shifts 
       WHERE workplace_id = $1
       ORDER BY start_time ASC`,
      [workplace_id]
    );
    res.json({ success: true, shifts: result.rows });
  } catch (err) {
    console.error('shift list error:', err);
    serverError(res, err);
  }
});

// ✅ 시간대 추가
// POST /api/shift/create
// Body: { workplace_id, name, start_time, end_time, max_workers }
router.post('/create', mustOwnWorkplace(), async (req, res) => {
  try {
    const { workplace_id } = req.body;
    if (!workplace_id) {
      return res.status(400).json({ message: '일하는 곳을 선택해 주세요.' });
    }
    const v = parseShiftInput(req.body);
    if (!v.ok) return res.status(400).json({ message: v.message });

    const result = await db.query(
      `INSERT INTO workplace_shifts 
        (workplace_id, name, start_time, end_time, max_workers)
       VALUES ($1, $2, $3, $4, $5) 
       RETURNING *`,
      [workplace_id, v.value.name, v.value.start, v.value.end, v.value.max]
    );

    res.json({ success: true, shift: result.rows[0] });
  } catch (err) {
    console.error('shift create error:', err);
    serverError(res, err);
  }
});

// ✅ 시간대 수정
// PUT /api/shift/:shift_id
// Body: { name, start_time, end_time, max_workers }
router.put('/:shift_id', mustOwnShift(), async (req, res) => {
  try {
    const { shift_id } = req.params;
    // 네 칸을 통째로 덮어쓰므로 전부 받아야 한다. 전에는 검사가 없어
    // name 만 보내면 start_time 이 NULL 이 되려다 500 이 났다
    const v = parseShiftInput(req.body);
    if (!v.ok) return res.status(400).json({ message: v.message });

    const result = await db.query(
      `UPDATE workplace_shifts 
       SET name = $1, start_time = $2, end_time = $3, max_workers = $4
       WHERE id = $5 
       RETURNING *`,
      [v.value.name, v.value.start, v.value.end, v.value.max, shift_id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ message: '이미 지워진 시간대예요.' });
    }

    res.json({ success: true, shift: result.rows[0] });
  } catch (err) {
    console.error('shift update error:', err);
    serverError(res, err);
  }
});

// ✅ 시간대 삭제
// DELETE /api/shift/:shift_id
router.delete('/:shift_id', mustOwnShift(), async (req, res) => {
  try {
    const { shift_id } = req.params;

    // 이 시간대를 사용하는 알바가 있는지 확인
    // 상태와 무관하게 센다 (v87).
    // 전에는 'active' 만 봐서, 쉬는 중(inactive)·종료(ended) 알바생이
    // 쓰는 시간대가 지워졌다. 그 사람의 shift_id 는 없는 행을 가리키게
    // 되고, 다시 일하게 되면 지각·연장이 아예 안 잡힌다
    const usageCheck = await db.query(
      `SELECT
         COUNT(*) AS total,
         COUNT(*) FILTER (WHERE status = 'active') AS active
       FROM staff_contracts WHERE shift_id = $1`,
      [shift_id]
    );
    const total = parseInt(usageCheck.rows[0].total);
    const active = parseInt(usageCheck.rows[0].active);
    if (total > 0) {
      const who = active > 0
        ? `알바생 ${active}명이 이 시간대로 일하고 있어요.`
        : '지금은 쉬거나 그만둔 알바생이 이 시간대에 연결돼 있어요.';
      return res.status(400).json({
        message: `${who} 먼저 다른 시간대로 옮겨 주세요.`,
      });
    }

    const result = await db.query(
      `DELETE FROM workplace_shifts WHERE id = $1 RETURNING *`,
      [shift_id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ message: '이미 지워진 시간대예요.' });
    }

    res.json({ success: true, message: '시간대가 삭제되었습니다' });
  } catch (err) {
    console.error('shift delete error:', err);
    serverError(res, err);
  }
});

module.exports = router;
const express = require('express');
const router = express.Router();
const db = require('../db');
const { verifyIdToken } = require('../utils/firebaseAdmin');

/**
 * Placeholder UID 차단 리스트
 * - 출시 후엔 절대 통과되면 안 되는 가짜 UID
 */
const BLOCKED_UIDS = new Set([
  'test_uid_001',
  'test_uid_002',
  'test_uid_003',
  'placeholder',
]);

/**
 * 로그인 / 회원가입 (Firebase UID + ID Token 기반)
 * 
 * Body: { firebase_uid, phone, name, role }
 * Header: Authorization: Bearer <firebase_id_token>
 * 
 * 동작:
 * 1. Authorization 헤더에 토큰이 있으면 검증 (강력 추천)
 * 2. 토큰 검증 시: uid 변조 차단, phone은 토큰 값 우선
 * 3. test_uid_001 같은 placeholder UID는 거부
 * 4. 기존 사용자는 조회, 신규는 생성
 */
router.post('/login', async (req, res) => {
  const { firebase_uid, phone, name, role } = req.body;

  // 필수 파라미터 검증
  if (!firebase_uid || !role) {
    return res.status(400).json({
      success: false,
      error: 'firebase_uid와 role은 필수입니다',
    });
  }

  // Placeholder UID 차단
  if (BLOCKED_UIDS.has(firebase_uid)) {
    console.warn(`⛔ Placeholder UID 거부: ${firebase_uid}`);
    return res.status(401).json({
      success: false,
      error: 'PLACEHOLDER_UID_BLOCKED',
      message: '유효하지 않은 인증 정보입니다.',
    });
  }

  // Authorization 헤더에서 토큰 추출
  const authHeader = req.headers.authorization || '';
  const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;

  // 토큰이 있으면 검증
  let verifiedPhone = phone;
  if (idToken) {
    try {
      const decoded = await verifyIdToken(idToken);

      // UID 변조 방지: 토큰의 uid와 body의 firebase_uid 일치 확인
      if (decoded.uid !== firebase_uid) {
        console.warn(`⛔ UID 변조 시도 - token.uid: ${decoded.uid}, body.firebase_uid: ${firebase_uid}`);
        return res.status(401).json({
          success: false,
          error: 'UID_MISMATCH',
          message: '토큰과 UID가 일치하지 않습니다.',
        });
      }

      // 토큰의 phone_number 우선 (변조 방지)
      if (decoded.phone_number) {
        verifiedPhone = decoded.phone_number;
      }
      console.log(`✅ ID Token 검증 성공 - UID: ${firebase_uid}, phone: ${verifiedPhone}`);
    } catch (tokenErr) {
      console.error('⛔ ID Token 검증 실패:', tokenErr.message);
      return res.status(401).json({
        success: false,
        error: 'INVALID_TOKEN',
        message: '유효하지 않은 인증 토큰입니다.',
      });
    }
  } else {
    // 토큰 없을 때: 경고만 하고 진행 (개발 편의를 위해)
    // ⚠️ 출시 전에는 이 분기를 제거하고 토큰을 강제해야 함
    console.warn(`⚠️ ID Token 없이 로그인 요청 - UID: ${firebase_uid} (개발 모드)`);
  }

  try {
    // 이미 있으면 조회, 없으면 생성
    let result = await db.query(
      'SELECT * FROM users WHERE firebase_uid = $1',
      [firebase_uid]
    );

    if (result.rows.length === 0) {
      // 신규 가입
      result = await db.query(
        'INSERT INTO users (firebase_uid, phone, name, role) VALUES ($1, $2, $3, $4) RETURNING *',
        [firebase_uid, verifiedPhone, name, role]
      );
      console.log(`✅ 신규 사용자 생성 - id: ${result.rows[0].id}, uid: ${firebase_uid}`);
    } else {
      console.log(`✅ 기존 사용자 로그인 - id: ${result.rows[0].id}, uid: ${firebase_uid}`);
    }

    res.json({ success: true, user: result.rows[0] });
  } catch (err) {
    console.error('❌ /login DB 에러:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 유저 정보 조회
router.get('/:firebase_uid', async (req, res) => {
  try {
    const result = await db.query(
      'SELECT * FROM users WHERE firebase_uid = $1',
      [req.params.firebase_uid]
    );
    res.json({ success: true, user: result.rows[0] });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 🔔 Push Token 저장 (앱 로그인 시 호출)
router.post('/push-token', async (req, res) => {
  const { user_id, push_token } = req.body;

  if (!user_id || !push_token) {
    return res.status(400).json({
      success: false,
      error: 'user_id와 push_token은 필수입니다',
    });
  }

  try {
    // 토큰은 기기 하나에 하나뿐이다. 같은 기기가 다른 계정에 묶여 있으면 먼저 떼어낸다.
    // (이게 없으면 폰에서 계정을 바꿔도 이전 계정 알림이 계속 이 폰으로 왔다)
    const freed = await db.query(
      'UPDATE users SET push_token = NULL WHERE push_token = $1 AND id <> $2 RETURNING id',
      [push_token, user_id]
    );
    if (freed.rows.length > 0) {
      const ids = freed.rows.map((r) => r.id).join(', ');
      console.log(`🔕 다른 계정의 같은 기기 토큰 해제 - user_id: ${ids}`);
    }

    const result = await db.query(
      'UPDATE users SET push_token = $1 WHERE id = $2 RETURNING id, push_token',
      [push_token, user_id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: '해당 user_id의 사용자를 찾을 수 없습니다',
      });
    }

    console.log(`✅ Push Token 저장 완료 - user_id: ${user_id}`);
    res.json({ success: true, user: result.rows[0] });
  } catch (err) {
    console.error('❌ Push Token 저장 실패:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 🔄 역할 전환 (설정 > 모드 전환에서 호출)
// 사업자가 알바도 하는 경우처럼 드문 상황을 위한 것.
// 로그인할 때는 역할을 바꾸지 않는다 — 잘못 눌러 권한이 바뀌면 안 되므로
// 반드시 설정에서 명시적으로 눌러야 한다.
router.patch('/role', async (req, res) => {
  const { user_id, role } = req.body;

  if (!user_id || (role !== 'worker' && role !== 'owner')) {
    return res.status(400).json({
      success: false,
      error: 'user_id 와 role(worker|owner)이 필요합니다',
    });
  }

  try {
    const result = await db.query(
      'UPDATE users SET role = $1 WHERE id = $2 RETURNING *',
      [role, user_id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: '해당 user_id의 사용자를 찾을 수 없습니다',
      });
    }
    console.log(`🔄 역할 전환 - user_id:  → `);
    res.json({ success: true, user: result.rows[0] });
  } catch (err) {
    console.error('❌ 역할 전환 실패:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 🔕 Push Token 삭제 (앱 로그아웃 시 호출)
// 지우지 않으면 로그아웃해도 이 기기로 그 계정 알림이 계속 온다.
router.delete('/push-token/:user_id', async (req, res) => {
  const { user_id } = req.params;

  try {
    const result = await db.query(
      'UPDATE users SET push_token = NULL WHERE id = $1 RETURNING id',
      [user_id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: '해당 user_id의 사용자를 찾을 수 없습니다',
      });
    }

    console.log(`🔕 Push Token 삭제 완료 - user_id: ${user_id}`);
    res.json({ success: true });
  } catch (err) {
    console.error('❌ Push Token 삭제 실패:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
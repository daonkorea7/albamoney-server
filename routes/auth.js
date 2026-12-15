const express = require('express');
const router = express.Router();
const db = require('../db');
const { verifyIdToken, authGuard, isEnforcing } = require('../utils/firebaseAdmin');
const admin = require('firebase-admin');
// 로그인 라우터라 전체에는 authGuard 를 걸 수 없다(로그인 전에는 토큰이 없으니까).
// 하지만 아래 몇 개는 "이미 로그인한 사람"이 쓰는 것이라 따로 건다.
// 특히 push-token 은 남의 user_id 로 내 기기를 등록하면 그 사람 알림을
// 내가 받게 되고, role 은 남의 권한을 바꿀 수 있었다.
const { mustBeMe, mustBeMyUid } = require('../utils/ownership');

/**
 * 전화번호를 한 가지 형태로 맞춘다.
 *
 * Firebase 토큰은 +821011111111 로 주는데 그걸 그대로 넣으면
 * 사장님 화면(staff 목록)에 "+821011111111" 이 그대로 뜬다.
 * 사람이 읽는 번호는 01011111111 이므로 이쪽으로 통일한다.
 * 기존에 저장된 행들도 전부 이 형태다.
 */
function toLocalPhone(raw) {
  const d = String(raw || '').replace(/\D/g, '');
  if (d.startsWith('82')) return '0' + d.slice(2);
  return d;
}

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
        verifiedPhone = toLocalPhone(decoded.phone_number);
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
  } else if (isEnforcing()) {
    // 토큰 없이 아무 firebase_uid 나 보내면 그 사람 계정 정보(이름·역할·전화번호)가
    // 그대로 돌아왔다. 앱은 Firebase 인증을 마친 뒤에 여기를 부르므로 토큰은 항상 있다.
    console.warn(`⛔ ID Token 없는 로그인 요청 차단 - UID: ${firebase_uid}`);
    return res.status(401).json({
      success: false,
      error: 'NO_TOKEN',
      message: '인증 정보가 없어요. 처음부터 다시 로그인해주세요.',
    });
  } else {
    console.warn(`⚠️ ID Token 없이 로그인 요청 - UID: ${firebase_uid} (차단 꺼짐)`);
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
router.get('/:firebase_uid', authGuard, mustBeMyUid(), async (req, res) => {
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
router.post('/push-token', authGuard, mustBeMe(), async (req, res) => {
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
/**
 * 전화번호 변경
 *
 * 앱이 Firebase 에서 번호를 먼저 바꾸고(uid 는 그대로), 여기로 알려 준다.
 * **번호는 본문이 아니라 토큰에서 읽는다.** 본문을 믿으면 아무 번호나
 * 적어 넣을 수 있고, 그러면 사장님 화면에 남의 번호가 뜨게 된다.
 *
 * phone 으로 사람을 찾는 곳은 없다(계약은 user_id 로 이어진다).
 * 그래서 번호를 바꿔도 지난 급여·출퇴근·근로계약서는 그대로 따라온다.
 */
router.patch('/phone', authGuard, mustBeMe(), async (req, res) => {
  const { user_id } = req.body;
  const phone = toLocalPhone(req.firebaseUser && req.firebaseUser.phone_number);

  if (!phone) {
    return res.status(400).json({
      success: false,
      error: 'NO_PHONE_IN_TOKEN',
      message: '인증 정보에 전화번호가 없어요. 다시 시도해주세요.',
    });
  }

  try {
    const result = await db.query(
      'UPDATE users SET phone = $1 WHERE id = $2 RETURNING id, name, phone, role',
      [phone, user_id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: '사용자를 찾을 수 없습니다' });
    }
    console.log(`📱 전화번호 변경 - user_id: ${user_id}`);
    res.json({ success: true, user: result.rows[0] });
  } catch (err) {
    console.error('전화번호 변경 실패:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

router.patch('/role', authGuard, mustBeMe(), async (req, res) => {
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
router.delete('/push-token/:user_id', authGuard, mustBeMe(), async (req, res) => {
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

// =========================================================
// 계정 삭제 (탈퇴)
//   DELETE /api/auth/account/:user_id
//
// users 행을 통째로 지우지 않는다. 지우면 상대방의 법정 보존 기록이
// 같이 끊긴다 — 사장님은 근로계약서·임금대장을 3년 보관할 의무가 있고
// (근로기준법 제42조), 알바생은 지난 급여명세서를 볼 수 있어야 한다.
// 그래서 개인정보만 지우고(익명화) 탈퇴 표시를 남긴다.
//
// 지우는 것 / 남기는 것은 개인정보처리방침에 적은 그대로다.
// 바꿀 때는 mobile/utils/legalContent.ts 도 같이 고칠 것.
// =========================================================
router.delete('/account/:user_id', authGuard, mustBeMe(), async (req, res) => {
  const user_id = Number(req.params.user_id);
  const client = await db.connect();

  try {
    await client.query('BEGIN');

    const meQ = await client.query(
      'SELECT id, role, firebase_uid, deleted_at FROM users WHERE id = $1',
      [user_id]
    );
    if (meQ.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, error: '사용자를 찾을 수 없습니다' });
    }
    const me = meQ.rows[0];
    if (me.deleted_at) {
      await client.query('ROLLBACK');
      return res.json({ success: true, already: true });
    }

    if (me.role === 'owner') {
      // 사장님: 알바생들의 기록은 남겨야 하므로 사업장을 지우지 않는다.
      // 대신 사업자 고유정보를 지우고, 고용 관계를 끝내고, QR 을 막는다.
      await client.query(
        'UPDATE businesses SET biz_number = NULL, hometax_token = NULL WHERE owner_id = $1',
        [user_id]
      );
      await client.query(`
        UPDATE staff_contracts SET status = 'ended'
         WHERE workplace_id IN (
           SELECT w.id FROM workplaces w
           JOIN businesses b ON w.business_id = b.id
          WHERE b.owner_id = $1
         )
      `, [user_id]);
      // QR 을 비워 더는 새로 연결되지 않게 한다
      await client.query(`
        UPDATE workplaces SET qr_code = NULL
         WHERE business_id IN (SELECT id FROM businesses WHERE owner_id = $1)
      `, [user_id]);
    } else {
      // 알바생: 사장님이 없는 일자리(직접입력·플랫폼)는 본인만의 기록이라
      // 남길 이유가 없다. 통째로 지운다.
      const soloQ = await client.query(
        'SELECT id FROM staff_contracts WHERE user_id = $1 AND workplace_id IS NULL',
        [user_id]
      );
      const soloIds = soloQ.rows.map((r) => r.id);
      if (soloIds.length > 0) {
        await client.query('DELETE FROM platform_earnings WHERE contract_id = ANY($1::int[])', [soloIds]);
        await client.query('DELETE FROM attendance_logs   WHERE contract_id = ANY($1::int[])', [soloIds]);
        await client.query('DELETE FROM payroll_summaries WHERE contract_id = ANY($1::int[])', [soloIds]);
        await client.query('DELETE FROM staff_contracts   WHERE id = ANY($1::int[])', [soloIds]);
      }
      // 사장님이 있는 일자리는 남긴다(사장님의 보존 의무). 다만 더는 일하지 않는다.
      await client.query(
        "UPDATE staff_contracts SET status = 'ended' WHERE user_id = $1 AND workplace_id IS NOT NULL",
        [user_id]
      );
    }

    // 개인정보 지우기.
    // firebase_uid 는 UNIQUE NOT NULL 이라 비울 수 없다. 실제 uid 와 절대
    // 겹치지 않는 값으로 바꿔 둬야 같은 번호로 다시 가입했을 때 옛 계정이
    // 되살아나지 않고 새 계정이 만들어진다.
    await client.query(`
      UPDATE users
         SET name = '탈퇴한 사용자',
             phone = NULL,
             push_token = NULL,
             firebase_uid = 'deleted:' || id,
             deleted_at = NOW()
       WHERE id = $1
    `, [user_id]);

    await client.query('COMMIT');

    // Firebase 계정도 지운다. 안 지우면 그 번호가 계속 묶여 있어
    // 같은 번호로 다시 가입할 수 없다.
    // Admin SDK 라 재로그인(requires-recent-login) 없이 지울 수 있다.
    try {
      await admin.auth().deleteUser(me.firebase_uid);
    } catch (e) {
      // 이미 없거나 지우지 못해도 DB 쪽은 끝났다. 로그만 남긴다.
      console.error('[계정삭제] Firebase 계정 삭제 실패:', me.firebase_uid, e.message);
    }

    console.log('🗑️ 계정 삭제 완료 - user_id:', user_id, 'role:', me.role);
    res.json({ success: true });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('account delete error:', err);
    res.status(500).json({ success: false, error: err.message });
  } finally {
    client.release();
  }
});

module.exports = router;

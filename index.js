const express = require('express');
const cors = require('cors');

require('dotenv').config();

const app = express();
app.use(cors());
app.use(express.json());

// Firebase Admin 초기화 (서버 시작 시 1회)
const { initFirebaseAdmin, authGuard } = require('./utils/firebaseAdmin');
try {
  initFirebaseAdmin();
} catch (err) {
  console.error('🔥 Firebase Admin 초기화 실패. 서버는 시작되지만 인증 API가 작동하지 않을 수 있습니다.');
  console.error(err);
}

// 라우터 연결
//
// /api/auth 는 로그인 자체를 다루므로 authGuard 를 걸지 않는다
// (내부에서 ID Token 을 직접 검증한다).
// 나머지는 전부 로그인한 사람만 쓸 수 있어야 한다 —
// 지금은 user_id 숫자만 바꾸면 남의 급여가 그대로 보인다.
//
// authGuard 는 AUTH_ENFORCE=1 일 때만 401 로 막는다.
// 그 전까지는 토큰 없는 요청을 로그로만 남긴다 (utils/firebaseAdmin.js 참고).
app.use('/api/auth', require('./routes/auth'));
app.use('/api/attendance', authGuard, require('./routes/attendance'));
app.use('/api/payroll', authGuard, require('./routes/payroll'));
app.use('/api/contract', authGuard, require('./routes/contract'));
app.use('/api/contract-doc', authGuard, require('./routes/contractDoc'));
app.use('/api/qr', authGuard, require('./routes/qr'));
app.use('/api/staff', authGuard, require('./routes/staff'));
app.use('/api/shift', authGuard, require('./routes/shift'));
app.use('/api/tax', authGuard, require('./routes/tax'));

// 서버 상태 확인
app.get('/', (req, res) => {
  res.json({ message: '알바머니 서버 정상 작동 중 🟢' });
});

// 뜰 때 한 번 스키마를 맞춘다.
// 로컬에 운영 DB 접속이 없어 migrate.js 를 손으로 돌릴 수 없다.
// ADD COLUMN IF NOT EXISTS 라 몇 번 돌아도 안전하다.
async function ensureSchema() {
  const db = require('./db');
  try {
    await db.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP');
  } catch (err) {
    console.error('⚠️ users.deleted_at 확인 실패(서버는 계속 뜬다):', err.message);
  }
  try {
    // 한 알바생에게 서명 대기 계약서는 한 장만. 두 장이 떠 있으면
    // 알바생은 어느 것에 서명해야 할지 알 수 없다.
    // 서명이 끝난 것(signed)은 여러 장이어도 된다 — 조건이 바뀌어
    // 계약을 갱신하면 지난 계약서도 남아야 한다
    await db.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS uniq_pending_employment_contract
      ON employment_contracts (staff_contract_id)
      WHERE status = 'sent'
    `);
  } catch (err) {
    // 이미 중복 행이 있으면 인덱스를 못 만든다. 라우트 쪽 검사가
    // 주 방어선이므로 서버는 그대로 띄운다
    console.error('⚠️ 계약서 중복 인덱스 생성 실패(라우트 검사는 동작):', err.message);
  }
  console.log('✅ 스키마 확인 완료');
}

const PORT = process.env.PORT || 3000;
app.listen(PORT, async () => {
  console.log(`✅ 서버 실행 중: http://localhost:${PORT}`);
  await ensureSchema();
});
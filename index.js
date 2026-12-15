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

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`✅ 서버 실행 중: http://localhost:${PORT}`);
});
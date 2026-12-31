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

  // 휴게시간 (v78)
  //
  // 🔴 전에는 앱 manual-checkin 화면이 휴게시간을 받아 **화면에서만** 빼고
  //    서버에는 보내지 않았다. 10:00~19:00 에 휴게 1시간이면 화면은
  //    "8시간" 인데 급여는 9시간치로 계산됐고, 앱을 다시 켜면 휴게가
  //    사라져 화면 숫자마저 9시간으로 늘었다. 어디에도 저장되지 않는
  //    값이었다.
  try {
    await db.query('ALTER TABLE attendance_logs ADD COLUMN IF NOT EXISTS break_minutes INTEGER NOT NULL DEFAULT 0');
  } catch (err) {
    console.error('⚠️ attendance_logs.break_minutes 확인 실패(서버는 계속 뜬다):', err.message);
  }

  // 기록 당시의 시급 (v81)
  //
  // 🔴 급여를 계산하는 쿼리가 전부 계약의 **현재** 시급을 읽고 있었다.
  //    사장님이 시급을 올리면 그 순간 **지난달 근무까지 새 시급으로
  //    다시 계산됐고**, 이미 보낸 급여명세서와 어긋났다. 실제로
  //    10,320원 → 12,000원으로 올리니 12월 합계가 54,180 → 63,000원이
  //    되고, 발송된 5월 명세서 안에서 "시급 12,000원 × 1시간" 인데
  //    총액은 10,320원으로 남았다 — 법적 서류인데 계산식이 안 맞는다.
  //
  //    NULL 을 허용한다. 옛 기록은 당시 시급을 알 길이 없어
  //    COALESCE 로 계약 시급을 쓴다(지금까지와 같은 동작).
  try {
    await db.query('ALTER TABLE attendance_logs ADD COLUMN IF NOT EXISTS hourly_wage INTEGER');
  } catch (err) {
    console.error('⚠️ attendance_logs.hourly_wage 확인 실패(서버는 계속 뜬다):', err.message);
  }
  // 사장님이 거절·시간조정에 남기는 사유 한 줄 (v90)
  //
  // 🔴 전에는 "❌ 출근 요청이 거절됐어요" 만 가고 이유를 적는 칸이
  //    서버·앱 어디에도 없었다. 알바생은 왜 거절됐는지 알 길이 없어
  //    앱 밖(카톡·전화)으로 물어보러 나가야 했다. 임금이 걸린 일이다.
  try {
    await db.query('ALTER TABLE attendance_logs ADD COLUMN IF NOT EXISTS owner_note TEXT');
    // 알바생이 요청할 때 남기는 한 줄 (v90)
    await db.query('ALTER TABLE attendance_logs ADD COLUMN IF NOT EXISTS worker_note TEXT');
  } catch (err) {
    console.error('⚠️ attendance_logs.owner_note 확인 실패(서버는 계속 뜬다):', err.message);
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
  // 조회용 인덱스.
  //
  // PostgreSQL 은 PRIMARY KEY 와 UNIQUE 에만 인덱스를 자동으로 만든다.
  // **외래키에는 만들지 않는다.** 라우트의 WHERE·JOIN 은 거의 전부
  // 외래키로 거는데(`sc.workplace_id` 30곳, `w.business_id` 23곳,
  // `al.contract_id` 22곳, `sc.user_id` 21곳) 인덱스가 하나도 없었다.
  // 지금은 데이터가 적어 체감이 없지만 `attendance_logs` 는 사람마다
  // 계속 쌓이는 테이블이라(한 명이 1년 일하면 300건) 전체 스캔이 된다.
  //
  // 복합 인덱스는 **선두 컬럼만으로도 쓰이므로** (contract_id) 단독
  // 조회까지 함께 커버한다. payroll_summaries 는 ON CONFLICT 가 쓰는
  // UNIQUE(contract_id, year, month) 가 이미 있어 넣지 않았다.
  const indexes = [
    ['attendance_logs', 'idx_attendance_contract_date', '(contract_id, clock_in)'],
    ['staff_contracts', 'idx_staff_contracts_user', '(user_id)'],
    ['staff_contracts', 'idx_staff_contracts_workplace', '(workplace_id)'],
    ['workplaces', 'idx_workplaces_business', '(business_id)'],
    ['businesses', 'idx_businesses_owner', '(owner_id)'],
    ['platform_earnings', 'idx_platform_earnings_contract', '(contract_id, earned_date)'],
    ['employment_contracts', 'idx_employment_contracts_worker', '(worker_user_id)'],
    ['employment_contracts', 'idx_employment_contracts_sc', '(staff_contract_id)'],
    ['workplace_shifts', 'idx_workplace_shifts_workplace', '(workplace_id)'],
    ['tax_reports', 'idx_tax_reports_biz', '(business_id, year, month)'],
  ];
  for (const [table, name, cols] of indexes) {
    // 하나가 실패해도 나머지는 만들어야 하므로 개별로 감싼다
    try {
      await db.query(`CREATE INDEX IF NOT EXISTS ${name} ON ${table} ${cols}`);
    } catch (err) {
      console.error(`⚠️ 인덱스 ${name} 실패(서버는 계속 뜬다):`, err.message);
    }
  }

  console.log('✅ 스키마 확인 완료');
}

const PORT = process.env.PORT || 3000;
app.listen(PORT, async () => {
  console.log(`✅ 서버 실행 중: http://localhost:${PORT}`);
  await ensureSchema();
});
/**
 * 소유권(인가) 검사
 *
 * authGuard 가 "로그인한 사람인지"를 본다면, 여기는 "이 데이터가 그 사람 것인지"를 본다.
 * 둘은 다른 문제다. 전에는 로그인만 하면 user_id 숫자를 바꿔서
 * 남의 급여·시급·알바생 명단을 그대로 볼 수 있었다.
 *
 * 쓰는 법 — 라우트 앞에 끼워 넣는다:
 *   router.get('/list/:business_id', mustOwnBusiness(), async (req, res) => { ... })
 *
 * 통과하면 req.me 에 { id, role } 이 담긴다.
 *
 * 테이블 관계:
 *   users.id ← businesses.owner_id ← workplaces.business_id ← staff_contracts.workplace_id
 *   staff_contracts.user_id 는 그 계약으로 일하는 알바생
 *   (직접입력·플랫폼 알바처는 workplace_id 가 NULL 이라 사장님이 없다. 알바생 본인만 주인)
 */

const pool = require('../db');

/** 토큰 주인을 users 에서 찾는다. 한 요청에 한 번만 조회한다. */
async function loadMe(req) {
  if (req.me !== undefined) return req.me;
  const uid = req.firebaseUser && req.firebaseUser.uid;
  if (!uid) {
    req.me = null;
    return null;
  }
  const r = await pool.query('SELECT id, role FROM users WHERE firebase_uid = $1', [uid]);
  req.me = r.rows[0] || null;
  return req.me;
}

function deny(res, message) {
  return res.status(403).json({
    success: false,
    error: 'FORBIDDEN',
    message: message || '접근 권한이 없어요.',
  });
}

function gone(res, message) {
  return res.status(404).json({
    success: false,
    error: 'NOT_FOUND',
    message: message || '찾을 수 없어요.',
  });
}

/**
 * 검사 함수를 미들웨어로 감싼다.
 * check 가 true 를 주면 통과, false 면 403, 던지면 500.
 *
 * **문자열을 주면 404 와 그 문구다.** 자원이 아예 없을 때 쓴다 —
 * 403 "접근 권한이 없어요" 는 틀린 말이고(권한 문제가 아니다),
 * 사용자에게 무엇을 해야 할지도 알려주지 못한다.
 * 실제로 알바생이 지운 요청을 사장님이 승인하려 하면 403 이 떴다.
 */
function guard(check, message) {
  return async (req, res, next) => {
    try {
      const me = await loadMe(req);
      if (!me) return deny(res, '로그인 정보를 찾을 수 없어요. 다시 로그인해주세요.');
      const ok = await check(req, me);
      if (typeof ok === 'string') return gone(res, ok);
      if (!ok) return deny(res, message);
      return next();
    } catch (err) {
      console.error('[소유권] 검사 중 오류:', err.message);
      return res.status(500).json({ success: false, error: '권한 확인 중 문제가 생겼어요.' });
    }
  };
}

/** 어디서 값을 꺼낼지. 주소(params) 를 먼저 보고 없으면 본문(body) 을 본다. */
function pick(req, name) {
  const v = (req.params && req.params[name]) ?? (req.body && req.body[name]);
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  // 숫자가 아니면 null. 전에는 NaN 이 그대로 SQL 로 가서
  // "invalid input syntax for type integer" → 500 "권한 확인 중 문제가 생겼어요" 가 났다.
  // 앱이 보내는 값은 아니지만 서버는 아무 값이나 받는다 (v54 의 교훈)
  return Number.isFinite(n) ? n : null;
}

/** 그 user_id 가 나 자신인지 */
function mustBeMe(name = 'user_id') {
  return guard((req, me) => pick(req, name) === me.id);
}

/** 그 firebase_uid 가 내 토큰의 uid 인지 */
function mustBeMyUid(name = 'firebase_uid') {
  return guard((req) => req.params[name] === req.firebaseUser.uid);
}

/** 내가 그 사업장의 사장인지 */
function mustOwnBusiness(name = 'business_id') {
  return guard(async (req, me) => {
    const id = pick(req, name);
    if (id === null) return false;
    const r = await pool.query('SELECT 1 FROM businesses WHERE id = $1 AND owner_id = $2', [id, me.id]);
    return r.rowCount > 0;
  });
}

/** 내가 그 매장(workplace) 을 가진 사장인지 */
function mustOwnWorkplace(name = 'workplace_id') {
  return guard(async (req, me) => {
    const id = pick(req, name);
    if (id === null) return false;
    // ⚠️ v67 에서 지점을 지울 수 있게 되면서 "이미 지워진 지점" 이라는
    //    상태가 새로 생겼다. 한 WHERE 에 묶으면 그것이 "권한 없음" 으로
    //    둔갑한다 — v39·v40·v48 에서 세 번 고친 그 구분이다.
    //    **되돌리는 길을 만들면 그 자원의 가드도 같이 갈라야 한다.**
    const r = await pool.query(
      `SELECT b.owner_id FROM workplaces w
       JOIN businesses b ON w.business_id = b.id
       WHERE w.id = $1`,
      [id]
    );
    if (r.rowCount === 0) return '이미 지워진 지점이에요';
    return r.rows[0].owner_id === me.id;
  });
}

/**
 * 그 계약(staff_contracts)에 관계된 사람인지.
 * 알바생 본인이거나, 그 계약이 걸린 매장의 사장이면 통과.
 */
async function canTouchContract(contractId, me) {
  if (contractId === null) return false;
  const r = await pool.query(
    `SELECT sc.user_id, b.owner_id
     FROM staff_contracts sc
     LEFT JOIN workplaces w ON sc.workplace_id = w.id
     LEFT JOIN businesses b ON w.business_id = b.id
     WHERE sc.id = $1`,
    [contractId]
  );
  if (r.rowCount === 0) return false;
  const row = r.rows[0];
  return row.user_id === me.id || row.owner_id === me.id;
}

function mustTouchContract(name = 'contract_id') {
  return guard((req, me) => canTouchContract(pick(req, name), me));
}

/**
 * 근로조건을 **바꾸는** 동작 — 그 계약이 걸린 매장의 사장만.
 *
 * ⚠️ 시급·근무시간대·고용상태는 사장님이 정하는 것이다. 전에는
 *    `mustTouchContract()` 라 **알바생도 통과했고, 자기 시급을 스스로
 *    올릴 수 있었다.** 바꾼 시급은 그 달 급여·세금·명세서에 그대로
 *    반영된다. v51(승인)·v52(QR)에 이어 같은 패턴이 세 번째다.
 *
 *    앱은 이 라우트들을 `owner/staff.tsx` 에서만 부르므로 화면은 그대로다.
 */
function mustOwnContract(name = 'contract_id') {
  return guard(async (req, me) => {
    const id = pick(req, name);
    if (id === null) return false;
    const r = await pool.query(
      `SELECT b.owner_id
         FROM staff_contracts sc
         LEFT JOIN workplaces w ON sc.workplace_id = w.id
         LEFT JOIN businesses b ON w.business_id = b.id
        WHERE sc.id = $1`,
      [id]
    );
    if (r.rowCount === 0) return '이미 지워진 계약이에요';
    const ownerId = r.rows[0].owner_id;
    return ownerId !== null && ownerId === me.id;
  }, '사장님만 바꿀 수 있어요.');
}

/** 그 계약의 알바생 본인만 (사장님은 안 됨 — 플랫폼 수입 등) */
function mustBeContractWorker(name = 'contract_id') {
  return guard(async (req, me) => {
    const id = pick(req, name);
    if (id === null) return false;
    const r = await pool.query('SELECT 1 FROM staff_contracts WHERE id = $1 AND user_id = $2', [id, me.id]);
    return r.rowCount > 0;
  });
}

/**
 * 출퇴근 **승인·거절** — 그 매장의 사장만.
 *
 * ⚠️ 전에는 `mustTouchAttendance()` 라 **알바생도 통과했다.** 알바생이
 *    자기 출퇴근 요청을 스스로 승인할 수 있었고, 승인된 근무는 급여에
 *    바로 반영된다 — 사장님은 승인한 적 없는 임금을 지게 된다.
 *    v24 는 "이 데이터가 그 사람 것인지" 만 봤고, "누가 승인할 수
 *    있는지" 는 보지 않았다.
 *
 *    사장님이 없는 일자리(직접입력·플랫폼)는 애초에 승인 대상이 아니다.
 *    그 기록은 만들 때부터 approved 다 (v24 의 그 구분).
 */
function mustApproveAttendance(name = 'id') {
  return guard(async (req, me) => {
    const id = pick(req, name);
    if (id === null) return false;
    const r = await pool.query(
      `SELECT b.owner_id
         FROM attendance_logs al
         JOIN staff_contracts sc ON al.contract_id = sc.id
         LEFT JOIN workplaces w ON sc.workplace_id = w.id
         LEFT JOIN businesses b ON w.business_id = b.id
        WHERE al.id = $1`,
      [id]
    );
    if (r.rowCount === 0) return '이미 지워진 기록이에요';
    const ownerId = r.rows[0].owner_id;
    return ownerId !== null && ownerId === me.id;
  }, '승인은 사장님만 할 수 있어요.');
}

/** 출퇴근 기록 한 건 — 그 기록이 걸린 계약으로 판단 */
function mustTouchAttendance(name = 'id') {
  return guard(async (req, me) => {
    const id = pick(req, name);
    if (id === null) return false;
    const r = await pool.query('SELECT contract_id FROM attendance_logs WHERE id = $1', [id]);
    // 권한 문제가 아니라 기록이 없는 것이다 → 404 (위 guard 설명 참고)
    if (r.rowCount === 0) return '이미 지워진 기록이에요';
    return canTouchContract(r.rows[0].contract_id, me);
  });
}

/** 플랫폼 수입 한 건 — 알바생 본인만 */
function mustOwnEarning(name = 'id') {
  return guard(async (req, me) => {
    const id = pick(req, name);
    if (id === null) return false;
    const r = await pool.query(
      `SELECT sc.user_id FROM platform_earnings pe
       JOIN staff_contracts sc ON pe.contract_id = sc.id
       WHERE pe.id = $1`,
      [id]
    );
    // 지울 수 있는 자원이라 "없음" 과 "남의 것" 을 갈라야 한다 (v39)
    if (r.rowCount === 0) return '이미 지워진 기록이에요';
    return r.rows[0].user_id === me.id;
  });
}

/**
 * 근로계약서(employment_contracts) — staff_contracts 와 id 체계가 다르니 섞지 말 것.
 * 받은 알바생 본인이거나 보낸 사업장의 사장이면 통과.
 */
function mustTouchEmploymentDoc(name = 'contract_id') {
  return guard(async (req, me) => {
    const id = pick(req, name);
    if (id === null) return false;
    const r = await pool.query(
      `SELECT ec.worker_user_id, b.owner_id
       FROM employment_contracts ec
       LEFT JOIN businesses b ON ec.business_id = b.id
       WHERE ec.id = $1`,
      [id]
    );
    // 권한 문제가 아니라 계약서가 없는 것이다 → 404 (v39 의 그 구분)
    if (r.rowCount === 0) return '이미 지워진 계약서예요';
    return r.rows[0].worker_user_id === me.id || r.rows[0].owner_id === me.id;
  });
}

/** 근로계약서에 서명 — 받은 알바생 본인만 (사장님이 대신 서명하면 안 된다) */
function mustBeDocWorker(name = 'contract_id') {
  return guard(async (req, me) => {
    const id = pick(req, name);
    if (id === null) return false;
    // ⚠️ 한 번에 `AND worker_user_id = $2` 로 거르면 **없는 계약서와 남의
    //    계약서를 구분할 수 없다.** 그러면 사장님이 회수한 계약서에 서명할 때
    //    "접근 권한이 없어요" 가 떴다 — 권한 문제가 아니라 사라진 것인데도.
    //    (실기기에서 재현함. v39·v40 에서 두 번 고친 그 구분이 여기만 빠져 있었다)
    const r = await pool.query(
      'SELECT worker_user_id FROM employment_contracts WHERE id = $1',
      [id]
    );
    if (r.rowCount === 0) return '이미 지워진 계약서예요';
    return r.rows[0].worker_user_id === me.id;
  });
}

/** 근무 시간대(shift) — 그 매장의 사장만 */
function mustOwnShift(name = 'shift_id') {
  return guard(async (req, me) => {
    const id = pick(req, name);
    if (id === null) return false;
    const r = await pool.query(
      `SELECT b.owner_id FROM workplace_shifts s
       JOIN workplaces w ON s.workplace_id = w.id
       JOIN businesses b ON w.business_id = b.id
       WHERE s.id = $1`,
      [id]
    );
    // 시간대도 지울 수 있다 → "없음" 과 "남의 것" 을 가른다 (v39)
    if (r.rowCount === 0) return '이미 지워진 시간대예요';
    return r.rows[0].owner_id === me.id;
  });
}

module.exports = {
  loadMe,
  deny,
  guard,
  canTouchContract,
  mustBeMe,
  mustBeMyUid,
  mustOwnBusiness,
  mustOwnWorkplace,
  mustTouchContract,
  mustOwnContract,
  mustBeContractWorker,
  mustTouchAttendance,
  mustApproveAttendance,
  mustOwnEarning,
  mustOwnShift,
  mustTouchEmploymentDoc,
  mustBeDocWorker,
};

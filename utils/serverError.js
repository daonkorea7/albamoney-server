/**
 * 예상 못 한 서버 오류(500) 응답.
 *
 * ⚠️ 전에는 라우트마다 `res.status(500).json({ error: err.message })` 였다.
 *    `err.message` 는 PostgreSQL 이 준 영문 오류라 **테이블 이름·컬럼 이름·
 *    제약조건 이름이 그대로 밖으로 나갔다** (66곳). 사용자에게는 읽을 수도
 *    없는 말이고, 밖에서 보면 DB 구조를 알려주는 셈이다.
 *
 * **일부러 `message` 를 넣지 않는다.**
 *    앱의 `utils/apiError.ts` 는 `message` 가 있으면 그것을 먼저 쓴다(v48).
 *    여기서 "처리 중 문제가 생겼어요" 같은 일반 문구를 넣으면 화면마다
 *    준비해 둔 구체적인 대비 문구("저장 중 문제가 발생했어요" 등)를
 *    덮어쓴다. `error` 에 코드만 두면 앱이 한글이 없다고 걸러내고
 *    **그 화면에 맞는 말**을 보여 준다.
 *
 *    400 처럼 "왜 안 되는지" 를 알려줄 수 있는 실패는 이것과 다르다.
 *    그런 곳은 `message` 에 한국어를 넣을 것.
 *
 * 원인은 서버 로그에만 남는다 (Railway 에서 본다).
 */
function serverError(res, err, where) {
  console.error(`[500]${where ? ' ' + where : ''}`, err);
  return res.status(500).json({ success: false, error: 'SERVER_ERROR' });
}

module.exports = { serverError };

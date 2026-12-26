/**
 * 입력값 검사 — 여러 라우트가 함께 쓴다.
 *
 * ⚠️ 왜 **상한**까지 보는가 (v21 에서 한 번 당했다)
 *    PostgreSQL `integer` 는 최대 2,147,483,647 이다. "0보다 큰가" 만
 *    검사하면 금액에 0 을 잘못 붙였을 때 DB 가 거부하고, 앱에는 이유
 *    없는 500 과 영문 오류만 간다. 플랫폼 수입(`amount`)이 그랬다.
 *    시급도 같은 `integer` 인데 검사가 아예 없거나 `<= 0` 뿐이었다.
 *
 *    상한을 넘기 전이라도 말이 안 되는 값은 막아야 한다. 시급 10,320 원에
 *    0 하나를 더 붙이면 103,200 원이 되고, 그 달 급여·세금·명세서가 전부
 *    그 숫자로 계산된다. DB 는 아무 불평도 하지 않는다.
 */

/** 시급 상한. 현실적인 최대치보다 넉넉하고 integer 범위보다 한참 아래 */
const MAX_HOURLY_WAGE = 1000000;

/**
 * 시급을 정수로 바꾼다.
 * @returns {{ ok: true, value: number } | { ok: false, message: string }}
 */
function parseHourlyWage(input, { required = true } = {}) {
  if (input === undefined || input === null || input === '') {
    if (required) return { ok: false, message: '시급을 입력해 주세요.' };
    return { ok: true, value: null };
  }

  const n = Number(input);
  if (!Number.isFinite(n)) {
    return { ok: false, message: '시급은 숫자로 입력해 주세요.' };
  }
  if (!Number.isInteger(n)) {
    return { ok: false, message: '시급은 원 단위로 입력해 주세요.' };
  }
  if (n <= 0) {
    return { ok: false, message: '시급은 0원보다 커야 해요.' };
  }
  if (n > MAX_HOURLY_WAGE) {
    return {
      ok: false,
      message: `시급이 너무 커요. ${MAX_HOURLY_WAGE.toLocaleString('ko-KR')}원까지 넣을 수 있어요.`,
    };
  }
  return { ok: true, value: n };
}


const MAX_NAME_LEN = 50;

/**
 * 일하는 곳 이름.
 *
 * qr.js 의 매장 이름 변경에는 50자 제한이 있는데 직접입력·플랫폼
 * 알바처 등록에는 아무 검사도 없었다. 길이가 제각각이면 목록 화면이
 * 깨지고, 빈 이름이 그대로 저장되면 무엇인지 알 수 없는 줄이 생긴다.
 */
function parseWorkplaceName(input) {
  const name = typeof input === 'string' ? input.trim() : '';
  if (!name) return { ok: false, message: '일하는 곳 이름을 입력해 주세요.' };
  if (name.length > MAX_NAME_LEN) {
    return { ok: false, message: `이름은 ${MAX_NAME_LEN}자까지 넣을 수 있어요.` };
  }
  return { ok: true, value: name };
}

module.exports = { parseHourlyWage, MAX_HOURLY_WAGE, parseWorkplaceName, MAX_NAME_LEN };

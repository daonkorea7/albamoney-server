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

/**
 * "YYYY-MM-DD" 날짜와 "HH:MM" 시각을 검사한다. (v57)
 *
 * `save-day` 는 본문의 date·시각을 \`${date}T${time}:00+09:00\` 으로
 * 이어 붙여 저장한다. 형식이 틀리면 DB 가 거부하고 앱에는 이유 없는
 * 500 만 간다 — v21 의 플랫폼 수입, v49 의 시급과 같은 함정이다.
 *
 * 없는 날짜(2026-02-30)까지 막는다. 형식만 보면 그건 통과해 버린다.
 */
function parseDateString(input) {
  const v = typeof input === "string" ? input.trim() : "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) {
    return { ok: false, message: "날짜 형식이 올바르지 않아요." };
  }
  const d = new Date(v + "T00:00:00Z");
  if (Number.isNaN(d.getTime()) || d.toISOString().substring(0, 10) !== v) {
    return { ok: false, message: "없는 날짜예요." };
  }
  return { ok: true, value: v };
}

/** "HH:MM" (24시간) */
function parseTimeString(input) {
  const v = typeof input === "string" ? input.trim() : "";
  const m = /^(\d{2}):(\d{2})$/.exec(v);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) {
    return { ok: false, message: "시간 형식이 올바르지 않아요." };
  }
  return { ok: true, value: v };
}


/**
 * 시간대 이름 (v87). 일하는 곳 이름과 길이 기준을 맞춘다
 */
function parseShiftName(input) {
  const name = typeof input === 'string' ? input.trim() : '';
  if (!name) return { ok: false, message: '시간대 이름을 입력해 주세요.' };
  if (name.length > MAX_NAME_LEN) {
    return { ok: false, message: `이름은 ${MAX_NAME_LEN}자까지 넣을 수 있어요.` };
  }
  return { ok: true, value: name };
}

/**
 * 시간대의 시각 (v87)
 *
 * parseTimeString 은 "HH:MM" 만 받는데, DB 는 "22:00:00" 으로 돌려준다.
 * 앱의 **지점 복사**(owner/qr.tsx)가 조회한 값을 그대로 다시 보내므로
 * 초까지 받아야 한다. 안 그러면 지점 추가가 통째로 깨진다
 */
function parseShiftTime(input) {
  const v = typeof input === 'string' ? input.trim() : '';
  if (/^\d{2}:\d{2}:\d{2}$/.test(v)) return parseTimeString(v.substring(0, 5));
  return parseTimeString(v);
}

/**
 * 한 시간대에 몇 명까지 (v87). 전에는 검증이 없어 -5 도 저장됐고
 * integer 범위를 넘으면 이유 없는 500 이 났다 (v21 금액과 같은 함정)
 */
const MAX_SHIFT_WORKERS = 999;
function parseMaxWorkers(input) {
  if (input === null || input === undefined || input === '') return { ok: true, value: 1 };
  const n = Number(input);
  if (!Number.isInteger(n)) return { ok: false, message: '인원은 정수로 넣어 주세요.' };
  if (n < 1) return { ok: false, message: '인원은 1명 이상이어야 해요.' };
  if (n > MAX_SHIFT_WORKERS) {
    return { ok: false, message: `인원은 ${MAX_SHIFT_WORKERS}명까지 넣을 수 있어요.` };
  }
  return { ok: true, value: n };
}

/**
 * 사장님이 남기는 사유 한 줄 (v90)
 *
 * 거절·삭제처럼 **알바생의 임금이 걸린 동작**에 왜 그랬는지를 적는다.
 * 전에는 "❌ 출근 요청이 거절됐어요" 만 가서 알바생이 이유를 알 길이
 * 없었고, 물어보려면 앱 밖(카톡·전화)으로 나가야 했다.
 *
 * **적지 않아도 된다.** 필수로 만들면 귀찮아서 "." 만 찍게 된다 —
 * 그러면 칸은 채워지는데 뜻은 없는, v32 가짜 "신고 완료" 와 같은 꼴이 된다.
 * 빈 값은 null 로 정규화한다(저장도 알림도 하지 않는다).
 */
const MAX_NOTE_LEN = 100;
function parseNote(input) {
  if (input === undefined || input === null) return { ok: true, value: null };
  if (typeof input !== 'string') {
    // 사장님 사유와 알바생 메모가 함께 쓰므로 한쪽 말투로 적지 않는다
    return { ok: false, message: '글자로 적어 주세요.' };
  }
  const note = input.trim();
  if (!note) return { ok: true, value: null };
  if (note.length > MAX_NOTE_LEN) {
    return { ok: false, message: `${MAX_NOTE_LEN}자까지 적을 수 있어요.` };
  }
  return { ok: true, value: note };
}

module.exports = {
  parseHourlyWage, MAX_HOURLY_WAGE,
  parseWorkplaceName, MAX_NAME_LEN,
  parseDateString, parseTimeString,
  parseBreakMinutes,
  parseShiftName, parseShiftTime, parseMaxWorkers,
  // 사장님 사유와 알바생 메모는 같은 규칙을 쓴다 (v90)
  parseNote, parseOwnerNote: parseNote, parseWorkerNote: parseNote,
  MAX_NOTE_LEN,
};

/**
 * 휴게시간(분) — 0 ~ 1440, 정수 (v78)
 *
 * 🔴 전에는 앱 manual-checkin 이 휴게시간을 화면에서만 빼고 서버에는
 *    보내지 않았다. 그래서 "8시간" 이라고 보여주고 9시간치 급여가
 *    계산됐고, 앱을 다시 켜면 휴게가 사라져 화면마저 틀려졌다.
 *
 * 안 보내면 0 (QR·수동 출퇴근 화면에는 휴게 입력이 없다).
 * 잘못된 값은 null — 호출부가 400 으로 돌려준다.
 */
function parseBreakMinutes(raw) {
  if (raw === undefined || raw === null || raw === '') return 0;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return null;
  if (n < 0 || n > 1440) return null;
  return n;
}


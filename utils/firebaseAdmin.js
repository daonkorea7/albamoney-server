/**
 * Firebase Admin SDK 초기화 + ID Token 검증 유틸
 * 
 * 사용처: routes/auth.js, 기타 보호된 라우트
 */

const admin = require('firebase-admin');
const path = require('path');

let initialized = false;

/**
 * Firebase Admin 초기화
 * - 로컬: firebase-service-account.json 파일 사용
 * - Railway/Production: FIREBASE_SERVICE_ACCOUNT 환경변수(JSON 문자열) 사용
 */
function initFirebaseAdmin() {
  if (initialized) return admin;

  try {
    let serviceAccount;

    // 1. 환경변수 우선 (Railway 배포)
    if (process.env.FIREBASE_SERVICE_ACCOUNT) {
      console.log('[Firebase Admin] 환경변수에서 서비스 계정 로드');
      serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    }
    // 2. 로컬 파일 fallback (개발 환경)
    else {
      const filePath = path.join(__dirname, '..', 'firebase-service-account.json');
      console.log('[Firebase Admin] 로컬 파일에서 서비스 계정 로드:', filePath);
      serviceAccount = require(filePath);
    }

    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
    });

    initialized = true;
    console.log('[Firebase Admin] 초기화 완료, project:', serviceAccount.project_id);
    return admin;
  } catch (error) {
    console.error('[Firebase Admin] 초기화 실패:', error.message);
    throw error;
  }
}

/**
 * Firebase ID Token 검증
 * 
 * @param {string} idToken - 클라이언트에서 보낸 ID Token
 * @returns {Promise<DecodedIdToken>} - 검증된 토큰 정보 (uid, phone_number 등)
 * @throws {Error} - 토큰이 유효하지 않을 때
 */
async function verifyIdToken(idToken) {
  if (!initialized) initFirebaseAdmin();
  
  try {
    const decoded = await admin.auth().verifyIdToken(idToken);
    console.log('[Firebase Admin] 토큰 검증 성공, UID:', decoded.uid);
    return decoded;
  } catch (error) {
    console.error('[Firebase Admin] 토큰 검증 실패:', error.code, error.message);
    throw new Error('INVALID_FIREBASE_TOKEN');
  }
}

/**
 * 미들웨어: Authorization 헤더에서 토큰 검증
 * 
 * 사용 예:
 *   router.get('/protected', authMiddleware, (req, res) => {
 *     // req.firebaseUser.uid 로 접근
 *   });
 */
async function authMiddleware(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;

  if (!token) {
    return res.status(401).json({ 
      success: false, 
      error: 'NO_TOKEN',
      message: '인증 토큰이 필요합니다.' 
    });
  }

  try {
    const decoded = await verifyIdToken(token);
    req.firebaseUser = decoded;
    next();
  } catch (error) {
    return res.status(401).json({ 
      success: false, 
      error: 'INVALID_TOKEN',
      message: '유효하지 않은 토큰입니다.' 
    });
  }
}

/**
 * 단계적으로 켜기 위한 미들웨어.
 *
 * 토큰을 한 번에 강제하면 어딘가 빠진 호출이 있을 때 앱이 통째로 멈춘다.
 * 그래서 두 단계로 나눈다.
 *
 *   1단계 : 토큰이 없거나 틀려도 통과시키고 세어 두기만 한다.
 *           GET /api/_authstats 에서 "토큰 없이 들어온 요청"이
 *           0 인지 확인한 뒤 다음 단계로 간다.
 *   2단계 : ENFORCE_AUTH 를 true 로 바꾸면 401 로 막는다.
 *
 * 토큰이 유효하면 두 단계 모두 req.firebaseUser 를 채우므로,
 * 라우트에서 "이 데이터가 이 사람 것인지" 확인하는 데 쓸 수 있다.
 */
// 토큰을 강제할지. 출시 전에 true 로 바꾼다.
// 급할 때 배포 없이 끄려면 Railway 에 AUTH_ENFORCE=0 을 넣으면 된다.
const ENFORCE_AUTH = false;

// 강제로 바꾸기 전에 "정말 모든 요청에 토큰이 붙는지" 눈으로 확인하려고 세어 둔다.
// Railway 로그를 매번 들여다볼 수 없어서 서버가 직접 알려주게 했다.
// 확인이 끝나면 이것과 /api/_authstats 는 지운다.
const authStats = { ok: 0, noToken: 0, badToken: 0, noTokenPaths: {} };

function isEnforcing() {
  if (process.env.AUTH_ENFORCE === '0') return false;
  return ENFORCE_AUTH || process.env.AUTH_ENFORCE === '1';
}

async function authGuard(req, res, next) {
  const enforce = isEnforcing();
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;

  if (!token) {
    if (enforce) {
      return res.status(401).json({
        success: false,
        error: 'NO_TOKEN',
        message: '로그인이 필요합니다.',
      });
    }
    authStats.noToken++;
    const key = `${req.method} ${req.path}`;
    authStats.noTokenPaths[key] = (authStats.noTokenPaths[key] || 0) + 1;
    console.warn(`⚠️ [인증] 토큰 없는 요청: ${key}`);
    return next();
  }

  try {
    req.firebaseUser = await verifyIdToken(token);
    authStats.ok++;
    return next();
  } catch (error) {
    if (enforce) {
      return res.status(401).json({
        success: false,
        error: 'INVALID_TOKEN',
        message: '로그인이 만료되었어요. 다시 로그인해주세요.',
      });
    }
    authStats.badToken++;
    console.warn(`⚠️ [인증] 토큰이 유효하지 않음: ${req.method} ${req.path}`);
    return next();
  }
}

module.exports = {
  initFirebaseAdmin,
  verifyIdToken,
  authMiddleware,
  authGuard,
  authStats,
  isEnforcing,
};
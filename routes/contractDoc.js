const express = require('express');
const router = express.Router();
const { serverError } = require('../utils/serverError');
const { mustBeMe, mustTouchContract, mustOwnBusiness, mustTouchEmploymentDoc, mustBeDocWorker } = require('../utils/ownership');
const pool = require('../db');
const { sendPushToUser } = require('../utils/push');
const { parseOwnerNote } = require('../utils/validate');

// =========================================================
// 근로계약서 발송·서명 API (employment_contracts 테이블)
//  - staff_contracts(고용관계)와 별개로, 법적 근로계약서 문서를 관리
//  - 작성 시점의 근로조건을 스냅샷으로 저장 (시급 변경돼도 계약서는 불변)
//  - status: 'sent'(발송·서명대기) → 'signed'(서명완료)
// =========================================================

// -----------------------------------------------------
// 1. [사업자] 계약서 작성 + 발송
//    POST /api/contract-doc/send
//    body: {
//      staff_contract_id, business_id, worker_user_id,
//      worker_name, workplace_name, hourly_wage,
//      work_schedule, start_date, end_date, job_description
//    }
//    → 작성과 동시에 'sent' 상태로 발송 (알바생 서명 대기)
// -----------------------------------------------------
router.post('/send', mustOwnBusiness(), async (req, res) => {
  try {
    const {
      staff_contract_id,
      business_id,
      worker_user_id,
      worker_name,
      workplace_name,
      hourly_wage,
      work_schedule,
      start_date,
      end_date,
      job_description,
    } = req.body;

    if (!staff_contract_id || !business_id || !worker_user_id) {
      return res.status(400).json({
        success: false,
        error: '필수 정보(알바생/사업장)가 누락됐어요',
      });
    }

    // 받는 사람이 정말 이 사업장 알바생인지 확인한다.
    // mustOwnBusiness 는 "내 사업장인가" 만 보므로 여기서 막지 않으면
    // 사장님 토큰으로 아무 user_id 에나 가짜 근로계약서를 보낼 수 있다.
    // (v24 에서 라우트 50곳에 소유권을 걸 때 빠졌던 곳)
    const own = await pool.query(`
      SELECT sc.user_id
      FROM staff_contracts sc
      JOIN workplaces w ON sc.workplace_id = w.id
      WHERE sc.id = $1 AND w.business_id = $2
    `, [staff_contract_id, business_id]);

    if (own.rows.length === 0) {
      return res.status(403).json({
        success: false,
        error: 'FORBIDDEN',
        message: '이 사업장의 알바생이 아니에요',
      });
    }
    if (Number(own.rows[0].user_id) !== Number(worker_user_id)) {
      return res.status(403).json({
        success: false,
        error: 'FORBIDDEN',
        message: '계약서를 받을 알바생이 맞지 않아요',
      });
    }

    // 서명 대기 계약서가 이미 있으면 막는다. 두 장이 떠 있으면 알바생은
    // 어느 것에 서명해야 할지 알 수 없다. 고쳐 보내려면 먼저 회수하면
    // 된다(v40). 서명이 끝난 것은 막지 않는다 — 조건이 바뀌어 계약을
    // 갱신하는 정당한 경우다
    const pending = await pool.query(
      `SELECT id FROM employment_contracts
       WHERE staff_contract_id = $1 AND status = 'sent'`,
      [staff_contract_id]
    );
    if (pending.rows.length > 0) {
      return res.status(400).json({
        success: false,
        message: '이미 보낸 계약서가 서명을 기다리고 있어요. 먼저 회수해 주세요.',
        pending_id: pending.rows[0].id,
      });
    }

    const result = await pool.query(`
      INSERT INTO employment_contracts (
        staff_contract_id, business_id, worker_user_id,
        worker_name, workplace_name, hourly_wage,
        work_schedule, start_date, end_date, job_description,
        status, sent_at
      ) VALUES (
        $1, $2, $3,
        $4, $5, $6,
        $7, $8, $9, $10,
        'sent', now()
      )
      RETURNING *
    `, [
      staff_contract_id,
      business_id,
      worker_user_id,
      worker_name || null,
      workplace_name || null,
      hourly_wage ? parseInt(hourly_wage, 10) : null,
      work_schedule || null,
      start_date || null,
      end_date || null,
      job_description || null,
    ]);

    const saved = result.rows[0];

    // 보내도 알바생이 모르면 소용이 없다. 근로계약서는 법적 문서인데
    // 전에는 알림이 없어서 알바생이 문서 탭에 직접 들어가야 발견했다.
    try {
      await sendPushToUser(pool, worker_user_id, {
        title: '📄 근로계약서가 도착했어요',
        body: `${saved.workplace_name || '일하는 곳'}에서 보냈어요 · 확인 후 서명해 주세요`,
        data: {
          type: 'contract_sent',
          // employment_contracts.id 다. staff_contracts.id 와 섞지 말 것 (v24)
          contract_id: saved.id,
          workplace_name: saved.workplace_name,
          screen: 'worker/contract',
        },
      });
    } catch (e) {
      console.warn('계약서 발송 푸시 실패:', e.message);
    }

    res.json({
      success: true,
      contract: saved,
      message: '근로계약서를 발송했어요',
    });
  } catch (err) {
    // 두 요청이 거의 동시에 오면 위 검사를 둘 다 통과하고 인덱스에서
    // 걸린다. 사장님에게 DB 오류를 보여줄 이유는 없다
    if (err.code === '23505') {
      return res.status(400).json({
        success: false,
        message: '이미 보낸 계약서가 서명을 기다리고 있어요. 먼저 회수해 주세요.',
      });
    }
    console.error('계약서 발송 에러:', err);
    serverError(res, err);
  }
});

// -----------------------------------------------------
// 2. [알바생] 서명
//    PUT /api/contract-doc/sign/:contract_id
//    body: { signature_data, signature_type }
//      signature_type: 'draw'(손서명) / 'checkbox'(체크동의)
//    → status 'signed' + signed_at 기록
// -----------------------------------------------------
router.put('/sign/:contract_id', mustBeDocWorker(), async (req, res) => {
  try {
    const { contract_id } = req.params;
    const { signature_data, signature_type } = req.body;

    if (!signature_data || !signature_type) {
      return res.status(400).json({
        success: false,
        error: '서명 정보가 필요해요',
      });
    }

    // 이미 서명한 계약서에 다시 서명하면 signed_at 이 덮어써진다.
    // 법적 문서의 서명 날짜가 바뀌는 것이라 막는다.
    // (WHERE 에 status 조건을 넣어 두 요청이 겹쳐도 한 번만 통과한다)
    const result = await pool.query(`
      UPDATE employment_contracts
      SET status = 'signed',
          signed_at = now(),
          signature_data = $1,
          signature_type = $2
      WHERE id = $3 AND status <> 'signed'
      RETURNING *
    `, [signature_data, signature_type, contract_id]);

    if (result.rows.length === 0) {
      // 없는 것인지, 이미 서명된 것인지 갈라서 알려준다 (v39 의 그 구분)
      const cur = await pool.query(
        'SELECT status FROM employment_contracts WHERE id = $1',
        [contract_id]
      );
      if (cur.rows.length === 0) {
        return res.status(404).json({
          success: false,
          message: '이미 지워진 계약서예요',
        });
      }
      return res.status(400).json({
        success: false,
        message: '이미 서명을 마친 계약서예요',
      });
    }

    const signed = result.rows[0];

    // 서명한 시급을 실제 급여 계산에도 반영한다 (v82)
    //
    // 🔴 계약서의 hourly_wage 와 급여를 계산하는 staff_contracts.hourly_wage
    //    가 아무 연결 없이 따로 놀고 있었다. 사장님이 계약서에 10,320원이라
    //    적어 서명을 받아 놓고 시급은 다른 숫자로 두면, **알바생이 동의한
    //    금액과 실제로 계산되는 금액이 달라진다.** 그대로 임금 다툼이다.
    //    QR 로 연결된 알바생은 시급이 0원으로 시작하므로(qr.js) 계약서만
    //    주고받고 시급 설정을 잊으면 급여가 0원으로 계산되기도 했다.
    //
    //    서명은 양쪽이 합의했다는 뜻이므로 그 숫자가 이긴다. 다만
    //    **여기서 한 번 맞출 뿐 그 뒤 인상은 자유다** — 시급을 올릴 때마다
    //    계약서를 새로 쓰게 하면 못 쓴다.
    //
    //    지난 기록은 흔들리지 않는다. v81 부터 기록에 그때의 시급이
    //    박혀 있기 때문이다(0원이던 기록은 NULL 이라 새 시급을 쓴다 —
    //    아직 시급이 정해지지 않았던 근무이므로 그게 맞다).
    let wageApplied = null;
    const docWage = parseInt(signed.hourly_wage, 10) || 0;
    if (docWage > 0 && signed.staff_contract_id) {
      try {
        const up = await pool.query(
          `UPDATE staff_contracts SET hourly_wage = $1
           WHERE id = $2 AND COALESCE(hourly_wage, 0) <> $1
           RETURNING hourly_wage`,
          [docWage, signed.staff_contract_id]
        );
        if (up.rows.length > 0) wageApplied = docWage;
      } catch (e) {
        // 시급을 못 맞춰도 서명 자체는 끝난 일이다. 막지 않는다
        console.warn('서명 시급 반영 실패:', e.message);
      }
    }

    // 서명했는데 사장님이 모르면 계약이 끝났는지 확인하러 매번 들어와야 한다.
    const owner = await pool.query(
      'SELECT owner_id FROM businesses WHERE id = $1',
      [signed.business_id]
    );
    if (owner.rows.length > 0) {
      try {
        await sendPushToUser(pool, owner.rows[0].owner_id, {
          title: '✍️ 근로계약서에 서명했어요',
          body: `${signed.worker_name || '알바생'}님이 ${signed.workplace_name || ''} 계약서에 서명했어요`,
          data: {
            type: 'contract_signed',
            contract_id: signed.id,
            screen: 'owner/documents',
          },
        });
      } catch (e) {
        console.warn('계약서 서명 푸시 실패:', e.message);
      }
    }

    res.json({
      success: true,
      contract: signed,
      wage_applied: wageApplied,
      message: wageApplied
        ? `서명이 완료됐어요. 시급 ${wageApplied.toLocaleString()}원이 적용돼요.`
        : '서명이 완료됐어요',
    });
  } catch (err) {
    console.error('계약서 서명 에러:', err);
    serverError(res, err);
  }
});

// -----------------------------------------------------
// 3. [알바생] 내가 받은 계약서 목록
//    GET /api/contract-doc/worker/:user_id
//    → 이 알바생에게 발송된 계약서들 (사업장명 포함)
// -----------------------------------------------------
router.get('/worker/:user_id', mustBeMe(), async (req, res) => {
  try {
    const { user_id } = req.params;

    const result = await pool.query(`
      SELECT
        ec.*,
        b.name AS business_name
      FROM employment_contracts ec
      LEFT JOIN businesses b ON ec.business_id = b.id
      WHERE ec.worker_user_id = $1
      ORDER BY ec.created_at DESC
    `, [user_id]);

    res.json({ success: true, contracts: result.rows });
  } catch (err) {
    console.error('알바생 계약서 목록 에러:', err);
    serverError(res, err);
  }
});

// -----------------------------------------------------
// 4. [공용] 계약서 상세 조회 (한 건)
//    GET /api/contract-doc/detail/:contract_id
// -----------------------------------------------------
router.get('/detail/:contract_id', mustTouchEmploymentDoc(), async (req, res) => {
  try {
    const { contract_id } = req.params;

    const result = await pool.query(`
      SELECT
        ec.*,
        b.name AS business_name,
        u.name AS worker_real_name,
        u.phone AS worker_phone
      FROM employment_contracts ec
      LEFT JOIN businesses b ON ec.business_id = b.id
      LEFT JOIN users u ON ec.worker_user_id = u.id
      WHERE ec.id = $1
    `, [contract_id]);

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: '계약서를 찾을 수 없어요',
      });
    }

    res.json({ success: true, contract: result.rows[0] });
  } catch (err) {
    console.error('계약서 상세 조회 에러:', err);
    serverError(res, err);
  }
});

// -----------------------------------------------------
// 5. [사업자] 특정 고용관계의 계약서 조회
//    GET /api/contract-doc/by-staff/:staff_contract_id
//    → staff 화면에서 알바생 한 명의 최신 계약서 상태/내용 확인용
// -----------------------------------------------------
router.get('/by-staff/:staff_contract_id', mustTouchContract('staff_contract_id'), async (req, res) => {
  try {
    const { staff_contract_id } = req.params;

    const result = await pool.query(`
      SELECT ec.*
      FROM employment_contracts ec
      WHERE ec.staff_contract_id = $1
      ORDER BY ec.created_at DESC
      LIMIT 1
    `, [staff_contract_id]);

    res.json({
      success: true,
      contract: result.rows[0] || null,
    });
  } catch (err) {
    console.error('고용관계별 계약서 조회 에러:', err);
    serverError(res, err);
  }
});

// -----------------------------------------------------
// 6. [사업자] 계약서 회수 (서명 전만)
//    DELETE /api/contract-doc/:contract_id
//
// 근로계약서는 법적 문서다. 누가 지울 수 있는지를 좁게 잡았다.
//  - 서명 전('sent'): 사장님만. 잘못 쓴 계약서를 회수하는 것이다
//  - 서명 후('signed'): 아무도 못 지운다. 양쪽이 합의한 문서이고,
//    사장님에게는 3년 보관 의무가 있다(근로기준법 제42조).
//    지울 수 있게 하면 알바생은 "계약서를 받은 적 없다" 는 말에
//    맞설 증거를 잃는다
//  - 알바생은 못 지운다. 받은 계약서는 본인에게 증거다
// -----------------------------------------------------
router.delete('/:contract_id', mustTouchEmploymentDoc('contract_id'), async (req, res) => {
  try {
    const { contract_id } = req.params;

    // 회수 사유 (v90). DELETE 본문은 중간 단계에서 흘릴 수 있어 쿼리도 본다
    const rawNote =
      req.body?.owner_note !== undefined ? req.body.owner_note : req.query.owner_note;
    const note = parseOwnerNote(rawNote);
    if (!note.ok) return res.status(400).json({ success: false, message: note.message });

    const r = await pool.query(`
      SELECT ec.id, ec.status, ec.worker_user_id, ec.workplace_name, b.owner_id
      FROM employment_contracts ec
      JOIN businesses b ON ec.business_id = b.id
      WHERE ec.id = $1
    `, [contract_id]);

    if (r.rows.length === 0) {
      return res.status(404).json({ success: false, message: '이미 지워진 계약서예요' });
    }
    const doc = r.rows[0];

    if (Number(doc.owner_id) !== Number(req.me.id)) {
      return res.status(403).json({
        success: false,
        error: 'FORBIDDEN',
        message: '계약서는 보낸 사장님만 회수할 수 있어요',
      });
    }

    if (doc.status === 'signed') {
      return res.status(400).json({
        success: false,
        message: '서명이 끝난 계약서는 지울 수 없어요',
      });
    }

    await pool.query('DELETE FROM employment_contracts WHERE id = $1', [contract_id]);

    // 받은 계약서가 말없이 사라지면 알바생이 혼란스럽다 (v38 삭제 알림과 같은 이유)
    try {
      await sendPushToUser(pool, doc.worker_user_id, {
        title: '📄 근로계약서가 회수됐어요',
        // 사유를 적었으면 그대로 싣는다. 법적 문서가 말없이 사라지면
        // 알바생은 왜인지 물을 곳도 없다 (v90)
        body: note.value
          ? `${doc.workplace_name || '일하는 곳'} · ${note.value}`
          : `${doc.workplace_name || '일하는 곳'}에서 보낸 계약서를 사장님이 거뒀어요`,
        data: { type: 'contract_deleted', screen: 'worker/documents' },
      });
    } catch (e) {
      console.warn('계약서 회수 푸시 실패:', e.message);
    }

    res.json({ success: true, deleted_id: Number(contract_id) });
  } catch (err) {
    console.error('계약서 회수 에러:', err);
    serverError(res, err);
  }
});

module.exports = router;
ALTER TABLE staff_contracts 
ADD COLUMN IF NOT EXISTS workplace_type VARCHAR(10) DEFAULT 'qr' 
CHECK (workplace_type IN ('qr', 'manual', 'platform'));

ALTER TABLE staff_contracts
ADD COLUMN IF NOT EXISTS workplace_name VARCHAR(100);

ALTER TABLE staff_contracts
ALTER COLUMN workplace_id DROP NOT NULL;

CREATE TABLE IF NOT EXISTS platform_earnings (
  id SERIAL PRIMARY KEY,
  contract_id INTEGER REFERENCES staff_contracts(id),
  earned_date DATE NOT NULL,
  amount INTEGER NOT NULL,
  memo TEXT,
  created_at TIMESTAMP DEFAULT NOW()
);
-- 계정 삭제 (v34)
-- users 행은 지우지 않는다. 지우면 상대방(사장님/알바생)의 법정 보존 기록인
-- 근로계약서·임금대장이 같이 끊긴다. 개인정보만 지우고 탈퇴 표시를 남긴다.
ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP;

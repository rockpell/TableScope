-- Sample data for trying TableScope by hand. Loaded once, when the data volume is empty.

CREATE TYPE customer_grade AS ENUM ('basic', 'gold', 'vip');

CREATE TABLE customers (
  id          BIGSERIAL PRIMARY KEY,
  name        TEXT NOT NULL,
  email       TEXT UNIQUE,
  grade       customer_grade NOT NULL DEFAULT 'basic',
  balance     NUMERIC(12,2) NOT NULL DEFAULT 0,
  profile     JSONB,
  avatar      BYTEA,
  is_active   BOOLEAN NOT NULL DEFAULT true,
  tags        TEXT[],
  memo        TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE customers IS '고객';
COMMENT ON COLUMN customers.name IS '이름';
COMMENT ON COLUMN customers.grade IS '등급';
COMMENT ON COLUMN customers.balance IS '적립금';
CREATE INDEX idx_customers_grade ON customers (grade, created_at);

CREATE TABLE products (
  id           SERIAL PRIMARY KEY,
  sku          VARCHAR(30) NOT NULL UNIQUE,
  name         TEXT NOT NULL,
  category     TEXT NOT NULL,
  price        NUMERIC(10,2) NOT NULL CHECK (price >= 0),
  stock        INTEGER NOT NULL DEFAULT 0,
  discontinued BOOLEAN NOT NULL DEFAULT false,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE products IS '상품';

CREATE TABLE orders (
  id          BIGSERIAL PRIMARY KEY,
  customer_id BIGINT NOT NULL REFERENCES customers (id),
  status      TEXT NOT NULL CHECK (status IN ('paid', 'shipped', 'cancelled', 'refunded')),
  total       NUMERIC(12,2) NOT NULL,
  ordered_at  TIMESTAMP(3) NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE orders IS '주문';
CREATE INDEX idx_orders_customer ON orders (customer_id);
CREATE INDEX idx_orders_status ON orders (status, ordered_at);

CREATE TABLE order_items (
  order_id    BIGINT NOT NULL REFERENCES orders (id),
  line_no     SMALLINT NOT NULL,
  product_id  INTEGER NOT NULL REFERENCES products (id),
  quantity    INTEGER NOT NULL,
  unit_price  NUMERIC(10,2) NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (order_id, line_no)
);
COMMENT ON TABLE order_items IS '주문 상품 (복합 기본 키)';
CREATE INDEX idx_order_items_product ON order_items (product_id);

CREATE TABLE no_pk_log (
  msg        TEXT,
  logged_at  TIMESTAMPTZ DEFAULT now()
);
COMMENT ON TABLE no_pk_log IS '기본 키 없는 테이블 (편집 불가 확인용)';

INSERT INTO customers (name, email, grade, balance, profile, avatar, is_active, tags, memo, created_at)
SELECT '고객' || n,
       CASE WHEN n % 50 = 0 THEN NULL ELSE 'user' || n || '@example.com' END,
       (ARRAY['basic', 'gold', 'vip'])[1 + n % 3]::customer_grade,
       n * 10.5,
       CASE WHEN n % 4 = 0 THEN NULL ELSE jsonb_build_object('age', 20 + n % 40, 'city', (ARRAY['서울', '부산', '대구', '제주'])[1 + n % 4]) END,
       CASE WHEN n % 5 = 0 THEN '\x89504E470D0A1A0A0000000D49484452'::bytea END,
       n % 11 <> 0,
       CASE WHEN n % 3 = 0 THEN ARRAY['신규', '쿠폰'] ELSE ARRAY['일반'] END,
       CASE WHEN n % 7 = 0 THEN repeat('긴 메모 텍스트 ', 40) END,
       now() - n * interval '1 hour'
FROM generate_series(1, 3000) n;

INSERT INTO products (sku, name, category, price, stock, discontinued)
SELECT 'SKU-' || lpad(n::text, 5, '0'),
       (ARRAY['세제', '청소포', '수세미', '고무장갑', '탈취제'])[1 + n % 5] || ' ' || n || '호',
       (ARRAY['주방', '욕실', '세탁', '거실'])[1 + n % 4],
       900 + n * 150,
       (n * 37) % 500,
       n % 23 = 0
FROM generate_series(1, 200) n;

INSERT INTO orders (customer_id, status, total, ordered_at)
SELECT 1 + n % 3000, (ARRAY['paid', 'shipped', 'cancelled', 'refunded'])[1 + n % 4], 0, now() - n * interval '1 minute'
FROM generate_series(1, 20000) n;

INSERT INTO order_items (order_id, line_no, product_id, quantity, unit_price)
SELECT o.id, l, 1 + (o.id * 7 + l * 13) % 200, 1 + (o.id + l) % 4, 900 + (1 + (o.id * 7 + l * 13) % 200) * 150
FROM orders o CROSS JOIN generate_series(1, 3) l
WHERE l <= 1 + o.id % 3;

UPDATE orders o SET total = t.total
FROM (SELECT order_id, sum(quantity * unit_price) AS total FROM order_items GROUP BY order_id) t
WHERE t.order_id = o.id;

INSERT INTO no_pk_log (msg) VALUES ('started'), ('loaded sample data');

CREATE VIEW vip_customers AS
SELECT id, name, email, balance FROM customers WHERE grade = 'vip';

CREATE VIEW customer_order_summary AS
SELECT c.id AS customer_id, c.name, count(o.id) AS order_count, coalesce(sum(o.total), 0) AS total_spent
FROM customers c LEFT JOIN orders o ON o.customer_id = c.id AND o.status IN ('paid', 'shipped')
GROUP BY c.id, c.name;

CREATE SCHEMA analytics;

CREATE TABLE analytics.events (
  id          BIGSERIAL PRIMARY KEY,
  kind        TEXT NOT NULL,
  payload     JSONB,
  occurred_at TIMESTAMPTZ NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE analytics.events IS '이벤트 로그';
CREATE INDEX idx_events_kind ON analytics.events (kind, occurred_at);

INSERT INTO analytics.events (kind, payload, occurred_at)
SELECT (ARRAY['page_view', 'click', 'search', 'purchase'])[1 + n % 4],
       jsonb_build_object('user', 1 + n % 3000, 'path', '/p/' || n % 200, 'ms', n % 900),
       now() - n * interval '1 second'
FROM generate_series(1, 5000) n;

ANALYZE;

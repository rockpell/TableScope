-- Sample data for trying TableScope by hand. Loaded once, when the data volume is empty.
SET NAMES utf8mb4;
SET SESSION cte_max_recursion_depth = 100000;

USE shop;

CREATE TABLE customers (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '고객 ID',
  name        VARCHAR(100) NOT NULL COMMENT '이름',
  email       VARCHAR(200) NULL COMMENT '이메일',
  grade       ENUM('basic','gold','vip') NOT NULL DEFAULT 'basic' COMMENT '등급',
  balance     DECIMAL(12,2) NOT NULL DEFAULT 0 COMMENT '적립금',
  profile     JSON NULL COMMENT '부가 정보',
  avatar      BLOB NULL COMMENT '프로필 이미지',
  is_active   TINYINT(1) NOT NULL DEFAULT 1 COMMENT '활성 여부',
  memo        TEXT NULL COMMENT '메모',
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '생성시각',
  updated_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '변경시각',
  PRIMARY KEY (id),
  UNIQUE KEY uq_customers_email (email),
  KEY idx_customers_grade (grade, created_at)
) COMMENT='고객';

CREATE TABLE products (
  id          INT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '상품 ID',
  sku         VARCHAR(30) NOT NULL COMMENT '상품 코드',
  name        VARCHAR(200) NOT NULL COMMENT '상품명',
  category    VARCHAR(50) NOT NULL COMMENT '분류',
  price       DECIMAL(10,2) NOT NULL COMMENT '판매가',
  stock       INT NOT NULL DEFAULT 0 COMMENT '재고',
  discontinued TINYINT(1) NOT NULL DEFAULT 0 COMMENT '판매 중지 여부',
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '생성시각',
  updated_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '변경시각',
  PRIMARY KEY (id),
  UNIQUE KEY uq_products_sku (sku),
  KEY idx_products_category (category)
) COMMENT='상품';

CREATE TABLE orders (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '주문 ID',
  customer_id BIGINT UNSIGNED NOT NULL COMMENT '고객 ID',
  status      VARCHAR(20) NOT NULL COMMENT '상태 (paid/shipped/cancelled/refunded)',
  total       DECIMAL(12,2) NOT NULL COMMENT '주문 금액',
  ordered_at  DATETIME(3) NOT NULL COMMENT '주문 시각',
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '생성시각',
  updated_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '변경시각',
  PRIMARY KEY (id),
  KEY idx_orders_customer (customer_id),
  KEY idx_orders_status (status, ordered_at),
  CONSTRAINT fk_orders_customer FOREIGN KEY (customer_id) REFERENCES customers (id)
) COMMENT='주문';

CREATE TABLE order_items (
  order_id    BIGINT UNSIGNED NOT NULL COMMENT '주문 ID',
  line_no     SMALLINT UNSIGNED NOT NULL COMMENT '주문 내 순번',
  product_id  INT UNSIGNED NOT NULL COMMENT '상품 ID',
  quantity    INT NOT NULL COMMENT '수량',
  unit_price  DECIMAL(10,2) NOT NULL COMMENT '주문 당시 단가',
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '생성시각',
  updated_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '변경시각',
  PRIMARY KEY (order_id, line_no),
  KEY idx_order_items_product (product_id),
  CONSTRAINT fk_order_items_order FOREIGN KEY (order_id) REFERENCES orders (id),
  CONSTRAINT fk_order_items_product FOREIGN KEY (product_id) REFERENCES products (id)
) COMMENT='주문 상품 (복합 기본 키)';

CREATE TABLE no_pk_log (
  msg         VARCHAR(100) NULL COMMENT '메시지',
  logged_at   DATETIME NULL COMMENT '기록 시각',
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '생성시각',
  updated_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '변경시각'
) COMMENT='기본 키 없는 테이블 (편집 불가 확인용)';

INSERT INTO customers (name, email, grade, balance, profile, avatar, is_active, memo, created_at)
WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM s WHERE n < 3000)
SELECT CONCAT('고객', n),
       IF(n % 50 = 0, NULL, CONCAT('user', n, '@example.com')),
       ELT(1 + n % 3, 'basic', 'gold', 'vip'),
       n * 10.5,
       IF(n % 4 = 0, NULL, JSON_OBJECT('age', 20 + n % 40, 'city', ELT(1 + n % 4, '서울', '부산', '대구', '제주'), 'tags', JSON_ARRAY('a', 'b'))),
       IF(n % 5 = 0, UNHEX('89504E470D0A1A0A0000000D49484452'), NULL),
       IF(n % 11 = 0, 0, 1),
       IF(n % 7 = 0, REPEAT('긴 메모 텍스트 ', 40), NULL),
       NOW() - INTERVAL n HOUR
FROM s;

INSERT INTO products (sku, name, category, price, stock, discontinued)
WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM s WHERE n < 200)
SELECT CONCAT('SKU-', LPAD(n, 5, '0')),
       CONCAT(ELT(1 + n % 5, '세제', '청소포', '수세미', '고무장갑', '탈취제'), ' ', n, '호'),
       ELT(1 + n % 4, '주방', '욕실', '세탁', '거실'),
       900 + n * 150,
       (n * 37) % 500,
       IF(n % 23 = 0, 1, 0)
FROM s;

INSERT INTO orders (customer_id, status, total, ordered_at)
WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM s WHERE n < 20000)
SELECT 1 + n % 3000, ELT(1 + n % 4, 'paid', 'shipped', 'cancelled', 'refunded'), 0, NOW(3) - INTERVAL n MINUTE
FROM s;

INSERT INTO order_items (order_id, line_no, product_id, quantity, unit_price)
SELECT o.id, l.line_no, 1 + (o.id * 7 + l.line_no * 13) % 200, 1 + (o.id + l.line_no) % 4, 900 + (1 + (o.id * 7 + l.line_no * 13) % 200) * 150
FROM orders o
JOIN (SELECT 1 AS line_no UNION ALL SELECT 2 UNION ALL SELECT 3) l ON l.line_no <= 1 + o.id % 3;

UPDATE orders o
JOIN (SELECT order_id, SUM(quantity * unit_price) AS total FROM order_items GROUP BY order_id) t ON t.order_id = o.id
SET o.total = t.total;

INSERT INTO no_pk_log (msg, logged_at) VALUES ('started', NOW()), ('loaded sample data', NOW());

CREATE VIEW vip_customers AS
SELECT id, name, email, balance FROM customers WHERE grade = 'vip';

CREATE VIEW customer_order_summary AS
SELECT c.id AS customer_id, c.name, COUNT(o.id) AS order_count, COALESCE(SUM(o.total), 0) AS total_spent
FROM customers c LEFT JOIN orders o ON o.customer_id = c.id AND o.status IN ('paid', 'shipped')
GROUP BY c.id, c.name;

CREATE DATABASE analytics CHARACTER SET utf8mb4;

CREATE TABLE analytics.events (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '이벤트 ID',
  kind        VARCHAR(30) NOT NULL COMMENT '종류',
  payload     JSON NULL COMMENT '내용',
  occurred_at DATETIME(3) NOT NULL COMMENT '발생 시각',
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '생성시각',
  updated_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '변경시각',
  PRIMARY KEY (id),
  KEY idx_events_kind (kind, occurred_at)
) COMMENT='이벤트 로그';

INSERT INTO analytics.events (kind, payload, occurred_at)
WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM s WHERE n < 5000)
SELECT ELT(1 + n % 4, 'page_view', 'click', 'search', 'purchase'),
       JSON_OBJECT('user', 1 + n % 3000, 'path', CONCAT('/p/', n % 200), 'ms', n % 900),
       NOW(3) - INTERVAL n SECOND
FROM s;

GRANT ALL PRIVILEGES ON shop.* TO 'app'@'%';
GRANT ALL PRIVILEGES ON analytics.* TO 'app'@'%';
GRANT PROCESS ON *.* TO 'app'@'%';

CREATE TABLE IF NOT EXISTS orders (
    id BIGINT NOT NULL AUTO_INCREMENT,
    order_date DATE NOT NULL,
    customer_name VARCHAR(80) NOT NULL,
    model_name VARCHAR(120) NOT NULL,
    weight DECIMAL(10, 2) NOT NULL,
    quantity INT NOT NULL DEFAULT 1,
    requirements TEXT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

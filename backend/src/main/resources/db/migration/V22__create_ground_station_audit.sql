CREATE TABLE ground_station_command (
    command_id VARCHAR(36) PRIMARY KEY,
    client_request_id VARCHAR(36) NOT NULL UNIQUE,
    device_code VARCHAR(64) NOT NULL,
    command_name VARCHAR(32) NOT NULL,
    request_json TEXT NOT NULL,
    requested_by VARCHAR(64) NOT NULL,
    requested_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    status VARCHAR(32) NOT NULL,
    detail VARCHAR(500),
    INDEX idx_ground_station_requested_at (requested_at)
);

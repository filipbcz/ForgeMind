-- Assemble and verify large chunked Windows authoring results entirely inside
-- PostgreSQL. This avoids materializing multiple copies of the payload in the
-- memory-constrained Studio API process.
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;

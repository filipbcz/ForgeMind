CREATE TABLE "windows_authoring_input_chunks" (
  "job_id" TEXT NOT NULL REFERENCES "windows_execution_jobs"("id") ON DELETE CASCADE,
  "chunk_index" INTEGER NOT NULL CHECK ("chunk_index" >= 0),
  "content" BYTEA NOT NULL CHECK (octet_length("content") BETWEEN 1 AND 4194304),
  PRIMARY KEY ("job_id", "chunk_index")
);

-- Preserve an already queued correction if its owning run is still active
-- after the worker drains. Failed historical runs remain audit records.
DO $$
DECLARE
  job_id_to_upgrade TEXT;
  patch_bytes BYTEA;
  patch_size INTEGER;
BEGIN
  FOR job_id_to_upgrade IN
    SELECT j.id FROM windows_execution_jobs j
    JOIN task_runs r ON r.id = j.run_id AND r.status = 'running'
    WHERE j.status = 'queued' AND j.pending_phase = 'author'
      AND pg_column_size(j.packet) > 4194304
    FOR UPDATE OF j
  LOOP
    SELECT convert_to(packet #>> '{step,priorPatch}', 'UTF8') INTO patch_bytes
      FROM windows_execution_jobs
      WHERE id = job_id_to_upgrade AND packet->>'protocolVersion' IN ('1', '2');
    patch_size := octet_length(patch_bytes);
    IF patch_size IS NULL OR patch_size = 0 OR patch_size > 536870912 THEN CONTINUE; END IF;
    INSERT INTO windows_authoring_input_chunks (job_id, chunk_index, content)
      SELECT job_id_to_upgrade, part, substring(patch_bytes FROM part * 4194304 + 1 FOR 4194304)
      FROM generate_series(0, (patch_size - 1) / 4194304) part;
    UPDATE windows_execution_jobs
      SET packet = jsonb_set(jsonb_set(packet #- '{step,priorPatch}', '{step,priorPatchRef}',
          jsonb_build_object('sha256', encode(sha256(patch_bytes), 'hex'), 'sizeBytes', patch_size)),
        '{protocolVersion}', '3'::jsonb)
      WHERE id = job_id_to_upgrade;
    patch_bytes := NULL;
  END LOOP;
END $$;

-- Adds an explicit paused task status for work that cannot run because a runtime dependency is
-- missing (for example no configured inference provider). A paused task is not a failed attempt:
-- it leaves the claimable set and returns to queued only through an owner resume.
ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_status_check;
ALTER TABLE tasks ADD CONSTRAINT tasks_status_check
  CHECK (status IN ('queued','running','waiting_approval','paused','succeeded','failed','cancelled'));

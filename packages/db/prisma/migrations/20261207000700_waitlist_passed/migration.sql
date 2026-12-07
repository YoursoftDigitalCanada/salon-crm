-- The offers a waitlisted client turned down or let run out ([{staffId, startsAt}]), so the same time isn't offered to
-- them again.
ALTER TABLE "waitlist" ADD COLUMN "passed" JSONB NOT NULL DEFAULT '[]';

SELECT app_secure_all();

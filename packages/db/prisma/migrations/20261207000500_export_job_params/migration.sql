-- What an export was asked for (format, ticked clients or filter) and what it produced (row count, error), like import_jobs.
ALTER TABLE export_jobs ADD COLUMN params jsonb NOT NULL DEFAULT '{}';
ALTER TABLE export_jobs ADD COLUMN totals jsonb NOT NULL DEFAULT '{}';

SELECT app_secure_all();

-- Phase 8 receipts (PLAN.md §2G "Receipts: print (80 mm thermal), PDF, email, WhatsApp"). Canadian receipts carry the
-- salon's GST/HST number and, in Quebec, its QST number, next to India's GSTIN (already kept). The prefix of invoice
-- numbers is at most 10 characters: India caps an invoice number at 16 and ours add 6 digits.
ALTER TABLE tenant_settings ADD COLUMN gst_hst_number text;
ALTER TABLE tenant_settings ADD COLUMN qst_number text;
ALTER TABLE tenant_settings ADD CONSTRAINT tenant_settings_invoice_prefix_len CHECK (invoice_prefix IS NULL OR char_length(invoice_prefix) <= 10);

SELECT app_secure_all();

// PostgreSQL JSON retains escaped NUL and lone surrogates allowed in document
// bodies. Keep indexed identifiers and revisions subject to the stricter wire rules.
export const upgradeSchema = `
ALTER TABLE or3.records ALTER COLUMN payload TYPE json USING payload::json;
ALTER TABLE or3.upload_intents ADD COLUMN published boolean NOT NULL DEFAULT false;
-- A legacy receipt has no publication bit. Protect all old originals during recovery.
UPDATE or3.upload_intents SET published = true WHERE storage_id IS NOT NULL;
ALTER TABLE or3.upload_intents ADD CHECK (NOT published OR storage_id IS NOT NULL);
`;

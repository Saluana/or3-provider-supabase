// Keep the rejected operation separate from the ledger. A held edit consumes
// no version, emits no webhook and cannot become a write on its own.
export const pushHoldSchema = `
CREATE TABLE or3.push_holds (
    evidence_id uuid NOT NULL REFERENCES or3.sync_evidence(id),
    user_id text NOT NULL,
    op_id text NOT NULL,
    intent text NOT NULL,
    operation json NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (evidence_id, user_id, op_id, intent)
);
`;

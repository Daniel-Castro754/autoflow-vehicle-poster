// Explicit expected schema checkpoint, independent of production migration definitions.
// Update once when a new migration is deliberately added. Historical upgrade
// fixtures retain their own fixed predecessor versions.
export const EXPECTED_SCHEMA_VERSION = 44
export const EXPECTED_SCHEMA_VERSIONS = Object.freeze(
  Array.from({ length: EXPECTED_SCHEMA_VERSION }, (_, i) => i + 1),
)

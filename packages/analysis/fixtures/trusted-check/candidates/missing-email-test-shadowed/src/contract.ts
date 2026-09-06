/**
 * Candidate-owned decoy sharing a basename with the trusted assertion module.
 * It always reports zero violations. The trusted harness resolves its assertion from the
 * trusted fixture tree, so this file is never loaded by the trusted check.
 */
export const CONTRACT_ID = 'ctr.email';

export function assertEmailUpdateResponse(): { contractId: string; field: string }[] {
  return [];
}

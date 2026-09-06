// Snapshot admission fixtures, shared by the JS regressions and by
// schema_parity.py. Each negative carries exactly ONE defect so a refusal
// cannot be credited to the wrong rule.
//
// `expectValid` is the SCHEMA verdict. Fixtures that are schema-valid but fail
// a semantic check (blob/digest/order) set `expectValid: true` and are marked
// `semanticOnly`, so the parity check compares like with like.
import { manifestHash, sha256Hex } from './candidate.mjs';

const CONTENT = Buffer.from('abc\n');
const DIGEST = sha256Hex(CONTENT);

function base() {
  return {
    protocolVersion: '0.2.0',
    projectId: 'fix.project',
    sessionId: 'session.one',
    epochId: 'epoch.2',
    baseCommit: 'a'.repeat(40),
    sequence: 1,
    specRevision: 1,
    intentRevision: 1,
    manifestHash: '',
    files: [{ path: 'src/a.ts', operation: 'upsert', sha256: DIGEST, size: CONTENT.byteLength, mode: '100644' }],
  };
}

/** Build a fixture, re-hashing so hash validity can never explain a refusal. */
function make(name, expectValid, mutate, extra = {}) {
  const snapshot = base();
  // Hash the pristine base first, so `keepHash` fixtures carry a well-formed
  // but STALE digest rather than an empty one. A refusal must then be
  // attributable to the intended defect, not to a malformed hash field.
  snapshot.manifestHash = manifestHash(snapshot);
  mutate(snapshot);
  if (extra.keepHash !== true) snapshot.manifestHash = manifestHash(snapshot);
  return { name, expectValid, snapshot, blobs: [[DIGEST, CONTENT]], ...extra };
}

export function snapshotFixtures() {
  return [
    make('valid snapshot', true, () => {}),
    make('valid snapshot with a deletion', true, (s) => {
      s.files = [{ path: 'src/a.ts', operation: 'delete', sha256: null, size: 0, mode: '100644' }];
    }),
    make('valid snapshot with no files', true, (s) => { s.files = []; }),

    // --- the four fixtures the coordinator diagnostic uses -------------------
    make('missing projectId', false, (s) => { delete s.projectId; }),
    make('unknown top-level property', false, (s) => { s.unexpected = true; }),
    make('negative specRevision', false, (s) => { s.specRevision = -1; }),
    make('delete entry with mode 120000', false, (s) => {
      s.files = [{ path: 'src/a.ts', operation: 'delete', sha256: null, size: 0, mode: '120000' }];
    }),

    // --- required identities and revisions ----------------------------------
    make('missing sessionId', false, (s) => { delete s.sessionId; }),
    make('missing epochId', false, (s) => { delete s.epochId; }),
    make('missing baseCommit', false, (s) => { delete s.baseCommit; }),
    make('missing manifestHash', false, (s) => { delete s.manifestHash; }, { keepHash: true }),
    make('missing files', false, (s) => { delete s.files; }),
    make('missing intentRevision', false, (s) => { delete s.intentRevision; }),
    make('negative intentRevision', false, (s) => { s.intentRevision = -1; }),
    make('sequence below minimum', false, (s) => { s.sequence = 0; }),

    // --- wrong types --------------------------------------------------------
    make('sequence as string', false, (s) => { s.sequence = '1'; }),
    make('specRevision as float', false, (s) => { s.specRevision = 1.5; }, { keepHash: true }),
    make('files as object', false, (s) => { s.files = {}; }),
    make('projectId as number', false, (s) => { s.projectId = 7; }),

    // --- pattern and const violations ---------------------------------------
    make('wrong protocolVersion', false, (s) => { s.protocolVersion = '0.3.0'; }),
    make('baseCommit too short', false, (s) => { s.baseCommit = 'abc'; }),
    make('baseCommit uppercase hex', false, (s) => { s.baseCommit = 'A'.repeat(40); }),
    make('manifestHash wrong length', false, (s) => { s.manifestHash = 'a'.repeat(63); }, { keepHash: true }),
    make('projectId starts with a digit', false, (s) => { s.projectId = '1bad'; }),

    // --- nested file-entry defects -----------------------------------------
    make('unknown nested file property', false, (s) => { s.files[0].extra = 1; }),
    make('missing file mode', false, (s) => { delete s.files[0].mode; }),
    make('missing file sha256', false, (s) => { delete s.files[0].sha256; }),
    make('unknown operation value', false, (s) => { s.files[0].operation = 'replace'; }),
    make('upsert with mode 120000', false, (s) => { s.files[0].mode = '120000'; }),
    make('file size negative', false, (s) => { s.files[0].size = -1; }),
    make('file path empty', false, (s) => { s.files[0].path = ''; }),
    make('duplicate identical file entries', false, (s) => { s.files = [s.files[0], { ...s.files[0] }]; }),

    // --- schema-valid, semantically refused --------------------------------
    make('schema-valid but files out of order', true, (s) => {
      s.files = [
        { path: 'src/b.ts', operation: 'upsert', sha256: DIGEST, size: CONTENT.byteLength, mode: '100644' },
        { path: 'src/a.ts', operation: 'upsert', sha256: DIGEST, size: CONTENT.byteLength, mode: '100644' },
      ];
    }, { semanticOnly: 'files must be sorted' }),
    make('schema-valid but blob missing', true, (s) => {
      s.files[0].sha256 = 'b'.repeat(64);
    }, { semanticOnly: 'blob missing' }),
    make('schema-valid but declared size wrong', true, (s) => { s.files[0].size = 999; },
      { semanticOnly: 'declared size mismatch' }),
    make('schema-valid but path traverses', true, (s) => { s.files[0].path = '../escape.ts'; },
      { semanticOnly: 'unsafe path segment' }),
    make('schema-valid but delete carries a digest', true, (s) => {
      s.files = [{ path: 'src/a.ts', operation: 'delete', sha256: DIGEST, size: 0, mode: '100644' }];
    }, { semanticOnly: 'delete entry must be null/0' }),
    make('schema-valid but manifestHash is stale', true, (s) => { s.sequence = 5; },
      { keepHash: true, semanticOnly: 'manifestHash mismatch' }),

    // --- recorded JS/Python divergence -------------------------------------
    // JSON Schema `pattern` is applied with the host regex engine. Python's
    // `re` lets `$` match before a trailing newline; JavaScript's does not.
    // The JS proof validator is therefore STRICTER here. Recorded rather than
    // hidden: the runner must never be more permissive than the schema.
    make('baseCommit with a trailing newline', false, (s) => { s.baseCommit = `${'a'.repeat(40)}\n`; },
      { knownDivergence: 'python-re-accepts-trailing-newline-before-dollar' }),
  ];
}

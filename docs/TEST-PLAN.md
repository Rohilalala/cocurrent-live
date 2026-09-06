# Acceptance and failure-injection plan

| Gate | Scenario                                                                                 | Required observable result                                                   | Owner               |
| ---- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------- |
| G01  | Valid source -> strict graph -> lead review                                              | Stable IDs, typed edges, exact source hashes and approved revision           | Aayush + Aditya     |
| G02  | Duplicate ID, dangling edge, wrong endpoint, task cycle                                  | Specific diagnostic; cannot approve                                          | Aayush              |
| G03  | Two simultaneous approvals at same base                                                  | One wins, one revision conflict; no lost event                               | Aditya              |
| G04  | Member/model tries approval, replayed challenge                                          | Denial; no active revision change                                            | Aditya + Satyam     |
| G05  | Frontend define                                                                          | Shared contract/constraints/acceptance loaded before first edit, then starts | Aayush + Satyam     |
| G06  | Ambiguous task, overlap, mandatory context overflow                                      | canStart=false with concrete reason                                          | Aayush + Aditya     |
| G07  | Approved contract changes after define                                                   | Affected bundle stale; next supported boundary refreshes                     | All                 |
| G08  | Atomic save, dropped event, reconnect, committed change                                  | Reconciled full overlay includes correct bytes/deletes/modes                 | Aditya Jee          |
| G09  | Two worktrees on one laptop                                                              | Separate bindings/cache/ports; no cross-session source/state                 | Aditya Jee + Satyam |
| G10  | Disjoint/same-line/delete-modify/three-participant assembly                              | Correct combined tree or conflict; original Git state unchanged              | Priyanshu           |
| G11  | Different-file API incompatibility                                                       | Clean Git assembly but failing contract/integration evidence                 | Priyanshu + Aayush  |
| G12  | Old pass completes after new snapshot                                                    | Historical/superseded result cannot turn current status green                | Aditya + Priyanshu  |
| G13  | Offline required participant                                                             | Incomplete candidate, visible exclusion; no project-wide pass                | Aditya              |
| G14  | Source test tries network/host/socket access, tampers with package scripts, or times out | Isolation blocks it; bounded failure logs                                    | Priyanshu           |
| G15  | Missing profile/dependencies/new empty repo                                              | setup_required; context still available                                      | All                 |
| G16  | Replayed request/event/worker attempt                                                    | Idempotent state, no duplicate approval or current result                    | Aditya + Aditya Jee |
| G17  | Real Claude + real Codex explicit workflows                                              | Versioned proof of invocation/MCP/context delivery/approval policy           | Satyam              |
| G18  | Windows host, five sessions, one job                                                     | Recorded resource peaks, bounded queue, usable target timings                | Aditya + Priyanshu  |

Every result records fixture commit, approved spec revision, session sequences, candidate/profile/image IDs, command, exit, duration and covered acceptance IDs. Negative controls must fail for the intended reason. The sample graph simulation is planning evidence for algorithm shape, not G01/G05 runtime acceptance. The synthetic Git probe is partial primitive evidence for G10, not full snapshot/runner proof.

Do not infer semantic correctness from clean Git or schema validity. Manual acceptance criteria appear as unverified/manual in coverage. Native permission prompts and model behavior require actual host testing; unit tests cannot prove they were seen by a human. No network in default tests; opt-in integration tests use synthetic source and a clearly declared host/service.

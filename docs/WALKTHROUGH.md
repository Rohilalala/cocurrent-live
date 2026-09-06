# Virtual end-to-end trace

This is a design simulation, not a recorded product run. The executable Python graph reference covers the deterministic graph portions; implementation tickets must prove the remaining transitions with real clients and containers.

| Step | Input                                      | Deterministic action                                                          | Human/native effect                                                        |
| ---- | ------------------------------------------ | ----------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| 1    | PRD + architecture + source hashes         | Native converter proposes explicit task/component/contract/acceptance records | Lead reviews missing questions and provenance                              |
| 2    | Valid proposal at revision 0               | Server validates shape/typed edges/coverage and stores immutable proposal     | Lead sees exact diff and digest                                            |
| 3    | Lead confirmation                          | CAS activates spec 1 and emits spec.approved                                  | Team shares one approved source of truth                                   |
| 4    | UI human asks to build email form          | Native agent resolves task.ui and sends explicit Intent                       | Server adds ctr.email, ac.email, con.lead; agent starts                    |
| 5    | API human asks to implement endpoint       | Native agent resolves task.api; context closure reaches same ctr.email        | Parallel tasks use one interface without ordering dependency               |
| 6    | Both save code                             | Companions reconcile complete overlays at sequences UI:1/API:1                | Server acknowledges distinct source identities                             |
| 7    | Candidate C1 selected                      | Private Git assembly + immutable harness checks                               | Current pass only if both required participants and checks included        |
| 8    | API saves response without email           | API:2 supersedes C1; graph identifies contract consumers                      | Clean Git assembly can still fail contract test; both see relevant finding |
| 9    | UI saves again while checks run            | UI:2 yields C3; older C2 result remains historical                            | Status cannot turn green from a delayed C1/C2 pass                         |
| 10   | Lead approves changed email contract       | Spec 2 invalidates affected bundles and evidence                              | Both native agents refresh at supported checkpoint                         |
| 11   | One agent pauses or disconnects            | Lease becomes inactive, required candidate incomplete                         | No unqualified all-team green; resume reconciles first                     |
| 12   | Finish against latest compatible candidate | Agent completion recorded with exact coverage                                 | Human acceptance/Git merge remain explicit later decisions                 |

In the graph reference, frontend mandatory IDs are task.ui, req.email, cmp.ui, ctr.email, con.lead, ac.email and check.email. Backend substitutes task.api/cmp.api while sharing the same contract and acceptance. Changing ctr.email reaches both tasks through inverse provides/consumes and affects edges. The algorithm uses explicit approved links; it does not infer dependencies from the word email.

Source capture is triggered by saved files, not PR submission. During a native long-running operation, verification can complete before the native agent reaches a context-delivery boundary; the result is available through status and injected only where the tested host permits. That timing limit is part of the product experience, not something an MCP server can wish away.

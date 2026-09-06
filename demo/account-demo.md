# Trusted account-email demo specification

[REQ-EMAIL]
Two people independently edit a producer and consumer against one agreed email response contract. This fixture demonstrates live integration and context delivery; it is not a deployed account application.

[ARCH-ACCOUNT]
The frontend component cmp.ui is src/consumer.ts, exporting renderAccountEmail(response). The backend component cmp.api is src/producer.ts, exporting updateEmail({email}). Both tasks may run concurrently against the approved contract; neither task requires completion of the other. Only the designated lead may approve contract changes.

[FIXTURE-DETAILS]
The logical PATCH /account/email contract accepts {email:string}. A valid request returns status 200 and body {userId:string,email:string}. An invalid request returns status 422 and body {code:"INVALID_EMAIL",field:"email"}. Contract paths include both src/producer.ts and src/consumer.ts. The trusted check profile is profile.demo.email, check.email verifies ac.email.

[AC-EMAIL]
The trusted scenario invokes both modules. For user@example.com, status must be 200 and the consumer must return the exact string "Email updated to user@example.com". An invalid email must return status 422 and "Invalid email; the field stays editable.". Response fields are checked separately. These strings are the fixture's vocabulary; no browser is exercised.

[MANUAL-LIMITS]
Authentication, durable persistence, audit logging, actual HTTP transport, focus, browser rendering and interactive editability are not verified by check.email. Their implementation is outside this demo, and they must remain visibly unverified. A passed check means only ac.email on the identified assembled candidate.

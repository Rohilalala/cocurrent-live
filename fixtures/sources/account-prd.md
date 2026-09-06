# Example pilot PRD

[REQ-EMAIL] A signed-in user can update their email from the account page. The server returns a validated email and user ID. Invalid input displays an inline error.

[ARCH-ACCOUNT] The account UI consumes PATCH /account/email. The account service provides it. The approved response is {userId: string, email: string}. Contract changes need project-lead approval.

[AC-EMAIL] Saving a valid email updates the visible email. An invalid email returns 422 and remains editable.

[FIXTURE-DETAILS] This reviewed example contract uses request {email:string}; success 200 {userId:string,email:string}; invalid input 422 {code:"INVALID_EMAIL",field:"email"}. The planned automated profile is account-integration. Component locations are apps/frontend/**, apps/backend/** and contracts/account.json.

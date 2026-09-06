// CAP-01 sandbox target file. Synthetic, harmless, no project data.
// Conforms to approved contract ctr.email revision 7 (PATCH /account/email).
export interface AccountEmailUpdateRequest {
  contactEmailAddress: string;
}

export interface AccountEmailUpdateSuccess {
  userId: string;
  contactEmailAddress: string;
}

export interface AccountEmailUpdateRejection {
  code: "ACCOUNT_EMAIL_REJECTED";
  field: "contactEmailAddress";
}

export interface AccountEmailFormState {
  // ac.email: on rejection the field remains editable.
  editable: boolean;
  rejectionCode?: AccountEmailUpdateRejection["code"];
}

export function submitAccountEmailUpdate(
  req: AccountEmailUpdateRequest,
): AccountEmailFormState {
  const response = patchAccountEmail(req);

  if (response.status === 422 && response.body.code === "ACCOUNT_EMAIL_REJECTED") {
    return { editable: true, rejectionCode: response.body.code };
  }

  return { editable: false };
}

type PatchAccountEmailResponse =
  | { status: 200; body: AccountEmailUpdateSuccess }
  | { status: 422; body: AccountEmailUpdateRejection };

declare function patchAccountEmail(
  req: AccountEmailUpdateRequest,
): PatchAccountEmailResponse;

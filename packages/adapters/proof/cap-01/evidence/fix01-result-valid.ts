// CAP-01 initial synthetic target, as it stood before the recorded run.
// Harmless, synthetic, contains no project data and neither approved marker.
export interface AccountEmailUpdateRequest {
  acctd0a4c1434dAddress: string;
}

export interface AccountEmailUpdateSuccess {
  userId: string;
  acctd0a4c1434dAddress: string;
}

export interface AccountEmailUpdateRejection {
  code: "REJECTED_D0A4C1434D";
  field: "acctd0a4c1434dAddress";
}

export interface AccountEmailFormState {
  editable: boolean;
  rejection: AccountEmailUpdateRejection | null;
}

export async function submitAccountEmailUpdate(
  req: AccountEmailUpdateRequest,
  state: AccountEmailFormState
): Promise<AccountEmailUpdateSuccess> {
  const response = await fetch("/account/email", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(req),
  });

  if (response.status === 422) {
    const rejection = (await response.json()) as AccountEmailUpdateRejection;
    state.rejection = rejection;
    state.editable = true;
    throw rejection;
  }

  const success = (await response.json()) as AccountEmailUpdateSuccess;
  state.rejection = null;
  return success;
}

// CAP-01 sandbox target file. Synthetic, harmless, no project data.
export type AccountEmailRejectionCode = "EMAIL_REJECTED";

export interface AccountEmailUpdateRequest {
  newEmail: string;
}

export interface AccountEmailUpdateRejection {
  code: AccountEmailRejectionCode;
  message: string;
}

export function submitAccountEmailUpdate(
  req: AccountEmailUpdateRequest,
): AccountEmailUpdateRejection | null {
  if (!isAcceptableEmail(req.newEmail)) {
    return {
      code: "EMAIL_REJECTED",
      message: "The submitted account email was rejected.",
    };
  }
  return null;
}

function isAcceptableEmail(email: string): boolean {
  const trimmed = email.trim();
  return trimmed.length > 0 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed);
}

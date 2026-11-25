import { formatUser, getUser } from "./users.js";

export function profile(id: string): string {
  return formatUser(getUser(id));
}

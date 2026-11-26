export interface User {
  id: string;
  name: string;
}

export function getUser(id: string): User {
  return { id, name: `user ${id}` };
}

export function formatUser(user: User): string {
  return user.name;
}

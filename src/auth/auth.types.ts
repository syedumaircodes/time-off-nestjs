import type { Request } from 'express';

export type Role = 'employee' | 'manager' | 'admin';

export interface AuthUser {
  employeeId: string;
  role: Role;
}

export interface AuthenticatedRequest extends Request {
  user?: AuthUser;
}

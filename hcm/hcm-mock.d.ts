import type { Server } from 'http';

export const HCM_MOCK_HOST: string;
export function createHcmMock(): unknown;
export function startHcmMock(port?: number): Promise<Server>;

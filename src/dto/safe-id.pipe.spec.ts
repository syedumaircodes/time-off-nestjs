import { describe, it, expect } from 'bun:test';
import { safeId } from './safe-id.pipe';

describe('safeId pipe', () => {
  const pipe = safeId('employeeId');

  it('accepts bounded identifiers', () => {
    expect(pipe.transform('employee_1')).toBe('employee_1');
    expect(pipe.transform('loc-1')).toBe('loc-1');
    expect(pipe.transform('550e8400-e29b-41d4-a716-446655440000')).toBe(
      '550e8400-e29b-41d4-a716-446655440000',
    );
  });

  it('rejects empty, oversized, and unsafe values', () => {
    expect(() => pipe.transform('')).toThrow();
    expect(() => pipe.transform('a'.repeat(129))).toThrow();
    expect(() => pipe.transform('bad id')).toThrow();
    expect(() => pipe.transform('bad\nvalue')).toThrow();
    expect(() => pipe.transform("x'; DROP TABLE")).toThrow();
  });
});

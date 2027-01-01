import { ValueTransformer } from 'typeorm';

/**
 * Persist day values as integer half-day units to avoid floating-point drift.
 * Public/entity values stay expressed in days (e.g. 2.5 -> stored as 5).
 */
export const halfDayUnitsTransformer: ValueTransformer = {
  to(value: number | null | undefined): number | null | undefined {
    if (value === null || value === undefined) return value;
    return Math.round(value * 2);
  },
  from(value: number | string | null | undefined): number | null | undefined {
    if (value === null || value === undefined) return value;
    return Number(value) / 2;
  },
};

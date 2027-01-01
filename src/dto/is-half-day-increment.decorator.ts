import { registerDecorator, ValidationOptions } from 'class-validator';

/**
 * Validates that a numeric value is an integer multiple of 0.5.
 *
 * class-validator's IsDivisibleBy passes the divisor to validator's
 * isDivisibleBy, which truncates non-integer divisors with parseInt(0.5) -> 0,
 * so every value fails. This checks half-day increments directly.
 */
export function IsHalfDayIncrement(validationOptions?: ValidationOptions) {
  return function (object: object, propertyName: string): void {
    registerDecorator({
      name: 'isHalfDayIncrement',
      target: object.constructor,
      propertyName,
      options: validationOptions,
      validator: {
        validate(value: unknown): boolean {
          return (
            typeof value === 'number' &&
            Number.isFinite(value) &&
            Number.isInteger(value * 2)
          );
        },
        defaultMessage(): string {
          return '$property must be a multiple of 0.5';
        },
      },
    });
  };
}

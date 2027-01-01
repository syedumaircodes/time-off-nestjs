import { BadRequestException, Injectable, PipeTransform } from '@nestjs/common';

const SAFE_ID_PATTERN = /^[A-Za-z0-9._:@-]+$/;
const MAX_ID_LENGTH = 128;

/**
 * Validates bounded identifier route parameters (employeeId, locationId,
 * requestId) so arbitrarily long or control-character values never reach
 * logs or queries.
 */
@Injectable()
export class SafeIdPipe implements PipeTransform<string, string> {
  constructor(private readonly paramName = 'id') {}

  transform(value: string): string {
    if (
      typeof value !== 'string' ||
      value.length === 0 ||
      value.length > MAX_ID_LENGTH ||
      !SAFE_ID_PATTERN.test(value)
    ) {
      throw new BadRequestException(
        `Invalid "${this.paramName}" parameter: must be 1-${MAX_ID_LENGTH} characters of [A-Za-z0-9._:@-]`,
      );
    }
    return value;
  }
}

export function safeId(paramName: string): SafeIdPipe {
  return new SafeIdPipe(paramName);
}

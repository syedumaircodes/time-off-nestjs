import { plainToInstance, Type } from 'class-transformer';
import {
  IsDefined,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUrl,
  Matches,
  Max,
  Min,
  validateSync,
} from 'class-validator';

export class EnvironmentVariables {
  @IsDefined()
  @IsString()
  @IsNotEmpty()
  HCM_WEBHOOK_SECRET: string;

  @IsDefined()
  @IsString()
  @IsNotEmpty()
  AUTH_TOKEN_SECRET: string;

  @IsDefined()
  @IsUrl({
    require_tld: false,
    require_protocol: true,
    require_valid_protocol: true,
  })
  HCM_BASE_URL: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(65535)
  PORT?: number;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  DATABASE_PATH?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  HCM_CONNECT_TIMEOUT_MS?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  HCM_READ_TIMEOUT_MS?: number;

  @IsOptional()
  @IsString()
  NODE_ENV?: string;

  @IsOptional()
  @IsString()
  DB_SYNCHRONIZE?: string;

  @IsOptional()
  @IsString()
  CORS_ORIGINS?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d+(\.\d+)?(b|kb|mb)$/i, {
    message: 'BODY_SIZE_LIMIT must look like 100kb or 1mb',
  })
  BODY_SIZE_LIMIT?: string;
}

export function validateEnvironment(
  config: Record<string, unknown>,
): Record<string, unknown> {
  const validated = plainToInstance(EnvironmentVariables, config, {
    enableImplicitConversion: false,
  });
  const errors = validateSync(validated, {
    skipMissingProperties: false,
  });
  if (errors.length > 0) {
    const details = errors
      .map(
        (error) =>
          `${error.property}: ${Object.values(
            error.constraints ?? {},
          ).join(', ')}`,
      )
      .join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }
  return { ...config, ...validated };
}

import {
  IsDivisibleBy,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class CreateRequestDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  locationId: string;

  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0.5)
  @Max(365)
  @IsDivisibleBy(0.5) // Whole days or half-day increments only
  days: number;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  requestId?: string;
}

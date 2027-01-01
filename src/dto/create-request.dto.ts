import {
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { IsHalfDayIncrement } from './is-half-day-increment.decorator';

export class CreateRequestDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  locationId: string;

  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0.5)
  @Max(365)
  @IsHalfDayIncrement() // Whole days or half-day increments only
  days: number;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  requestId?: string;
}

import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsNotEmpty,
  IsNumber,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

export class BalanceItem {
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  employeeId: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  locationId: string;

  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  @Max(36500)
  balance: number;
}

export class BatchSyncDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(1000)
  @ValidateNested({ each: true })
  @Type(() => BalanceItem)
  balances: BalanceItem[];
}

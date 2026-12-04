import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import type { NodeDesiredState } from '../transfer-node.types';

export const NODE_DESIRED_STATES: readonly NodeDesiredState[] = [
  'ACTIVE',
  'PAUSED',
  'DRAINING',
];

export const LOG_LEVEL_VALUES = ['debug', 'info', 'warn', 'error'] as const;

export class CreateTransferNodeDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  publicUrl?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  region?: string | null;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000)
  weight?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(256)
  workerPoolSize?: number | null;

  @IsOptional()
  @IsInt()
  @Min(64)
  @Max(10_485_760)
  maxBufferDiskMb?: number | null;

  @IsOptional()
  @IsString()
  @IsIn(LOG_LEVEL_VALUES)
  logLevel?: string | null;
}

export class UpdateTransferNodeDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  publicUrl?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  region?: string | null;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000)
  weight?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(256)
  workerPoolSize?: number | null;

  @IsOptional()
  @IsInt()
  @Min(64)
  @Max(10_485_760)
  maxBufferDiskMb?: number | null;

  @IsOptional()
  @IsString()
  @IsIn(LOG_LEVEL_VALUES)
  logLevel?: string | null;
}

export class SetTransferNodeStateDto {
  @IsString()
  @IsIn(NODE_DESIRED_STATES)
  desiredState!: NodeDesiredState;
}

export class CreateTelegramBotDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  token!: string;

  @IsOptional()
  @IsBoolean()
  isMain?: boolean;

  @IsOptional()
  @IsBoolean()
  isUploadEnabled?: boolean;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(120)
  rateLimitPerMin?: number;
}

export class UpdateTelegramBotDto {
  @IsOptional()
  @IsBoolean()
  isMain?: boolean;

  @IsOptional()
  @IsBoolean()
  isUploadEnabled?: boolean;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(120)
  rateLimitPerMin?: number;
}

import { Transform } from 'class-transformer';
import {
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
} from 'class-validator';

export class SendPortfolioMessageDto {
  @IsUUID('4', { message: 'conversationId must be a valid UUID.' })
  conversationId: string;

  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString({ message: 'message must be a string.' })
  @MinLength(1, { message: 'message cannot be empty.' })
  @MaxLength(4000, { message: 'message exceeds maximum allowed length.' })
  message: string;

  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  clientMessageId?: string;
}

import { Module } from '@nestjs/common';
import { AiContextService } from './ai-context.service';
import { AiService } from './ai.service';
import { ConversationLockService } from './conversation-lock.service';

@Module({
  providers: [AiContextService, AiService, ConversationLockService],
  exports: [AiContextService, AiService, ConversationLockService],
})
export class AiModule {}

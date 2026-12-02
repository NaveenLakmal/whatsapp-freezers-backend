import { Module } from '@nestjs/common';
import { AiModule } from '../modules/ai/ai.module';
import { PortfolioWhatsAppSyncService } from './portfolio-whatsapp-sync.service';
import { WhatsAppConversationService } from './whatsapp-conversation.service';
import { WhatsAppService } from './whatsapp.service';

@Module({
  imports: [AiModule],
  providers: [
    WhatsAppService,
    WhatsAppConversationService,
    PortfolioWhatsAppSyncService,
  ],
  exports: [
    WhatsAppService,
    WhatsAppConversationService,
    PortfolioWhatsAppSyncService,
  ],
})
export class WhatsAppModule {}

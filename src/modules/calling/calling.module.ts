import { Module } from '@nestjs/common';
import { WhatsAppModule } from '../../whatsapp/whatsapp.module';
import { PortfolioChatModule } from '../portfolio-chat/portfolio-chat.module';
import { CallingGateway } from './calling.gateway';
import { CallingService } from './calling.service';

@Module({
  imports: [WhatsAppModule, PortfolioChatModule],
  providers: [CallingService, CallingGateway],
  exports: [CallingService],
})
export class CallingModule {}

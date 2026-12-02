import { Module } from '@nestjs/common';
import { RateLimitGuard } from '../../common/rate-limit.guard';
import { AiModule } from '../ai/ai.module';
import { PortfolioChatController } from './portfolio-chat.controller';
import { PortfolioChatGateway } from './portfolio-chat.gateway';
import { PortfolioChatService } from './portfolio-chat.service';
import { PortfolioSessionGuard } from './portfolio-session.guard';

@Module({
  imports: [AiModule],
  controllers: [PortfolioChatController],
  providers: [
    PortfolioChatService,
    PortfolioSessionGuard,
    PortfolioChatGateway,
    RateLimitGuard,
  ],
  exports: [PortfolioChatService],
})
export class PortfolioChatModule {}

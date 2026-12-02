import { ForbiddenException, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Namespace, Socket } from 'socket.io';
import { parseCookies } from '../../common/cookie.util';
import {
  PortfolioChatService,
  type SerializedPortfolioMessage,
} from './portfolio-chat.service';

@WebSocketGateway({
  namespace: '/portfolio-chat',
  transports: ['polling', 'websocket'],
})
export class PortfolioChatGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect
{
  @WebSocketServer()
  server: Namespace;

  private readonly logger = new Logger(PortfolioChatGateway.name);

  constructor(
    private readonly config: ConfigService,
    private readonly portfolioChat: PortfolioChatService,
  ) {}

  afterInit(namespace: Namespace): void {
    // Authenticate during Socket.IO namespace middleware so client.data.visitorId
    // is guaranteed to exist before the client receives 'connect' and emits events.
    if (typeof namespace?.use === 'function') {
      namespace.use((socket, next) => {
        void this.authenticateSocket(socket)
          .then((ok) => {
            if (ok) {
              next();
            } else {
              next(
                new Error('Unauthorized: invalid or expired visitor session.'),
              );
            }
          })
          .catch(() => {
            next(new Error('Unauthorized: session verification failed.'));
          });
      });
    }
    this.logger.log('PortfolioChat Socket.IO gateway initialized.');
  }

  private async authenticateSocket(client: Socket): Promise<boolean> {
    if (client.data?.visitorId) {
      return true;
    }

    const cookieName =
      this.config.get<string>('portfolioChat.sessionCookieName') ??
      'portfolio_chat_session';

    const cookies = parseCookies(client.handshake.headers.cookie);
    const rawToken = cookies[cookieName];

    if (!rawToken) {
      this.logger.warn(
        `Portfolio WS rejected: missing session cookie [socket=${client.id}]`,
      );
      return false;
    }

    const session = await this.portfolioChat.validateSessionToken(rawToken);
    if (!session) {
      this.logger.warn(
        `Portfolio WS rejected: invalid or expired session [socket=${client.id}]`,
      );
      return false;
    }

    client.data.visitorId = session.visitorId;
    client.data.sessionId = session.sessionId;
    return true;
  }

  async handleConnection(client: Socket): Promise<void> {
    const authenticated = await this.authenticateSocket(client);
    if (!authenticated) {
      client.emit('auth-error', {
        message: 'Unauthorized: visitor session is invalid or expired.',
      });
      client.disconnect(true);
      return;
    }

    this.logger.log(
      `Portfolio WS connected [socket=${client.id} visitorId=${client.data.visitorId}]`,
    );
  }

  handleDisconnect(client: Socket): void {
    this.logger.log(`Portfolio WS disconnected [socket=${client.id}]`);
  }

  @SubscribeMessage('join-conversation')
  async handleJoinConversation(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { conversationId?: string },
  ): Promise<{ ok: boolean; conversationId?: string; error?: string }> {
    const visitorId = client.data?.visitorId as string | undefined;
    if (!visitorId) {
      client.disconnect(true);
      return { ok: false, error: 'Unauthorized' };
    }

    const conversationId = payload?.conversationId?.trim();
    if (!conversationId) {
      return { ok: false, error: 'conversationId is required.' };
    }

    try {
      await this.portfolioChat.verifyConversationOwnership(
        visitorId,
        conversationId,
      );
      await client.join(this.roomName(conversationId));
      return { ok: true, conversationId };
    } catch (err) {
      const message =
        err instanceof ForbiddenException
          ? err.message
          : 'Unable to join conversation.';
      client.emit('message-error', {
        conversationId,
        error: message,
        retryable: false,
      });
      return { ok: false, error: message };
    }
  }

  @SubscribeMessage('leave-conversation')
  async handleLeaveConversation(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { conversationId?: string },
  ): Promise<{ ok: boolean }> {
    const conversationId = payload?.conversationId?.trim();
    if (conversationId) {
      await client.leave(this.roomName(conversationId));
    }
    return { ok: true };
  }

  @OnEvent('portfolio.bot.typing')
  handleBotTyping(payload: {
    conversationId: string;
    isTyping: boolean;
  }): void {
    this.server
      ?.to(this.roomName(payload.conversationId))
      .emit('bot-typing', payload);
  }

  @OnEvent('portfolio.message.created')
  handleNewMessage(payload: {
    conversationId: string;
    message: SerializedPortfolioMessage;
  }): void {
    this.server
      ?.to(this.roomName(payload.conversationId))
      .emit('new-message', payload);
  }

  @OnEvent('portfolio.message.error')
  handleMessageError(payload: {
    conversationId: string;
    error: string;
    retryable: boolean;
    visitorMessageId?: string;
    clientMessageId?: string;
  }): void {
    this.server
      ?.to(this.roomName(payload.conversationId))
      .emit('message-error', payload);
  }

  private roomName(conversationId: string): string {
    return `portfolio:conv:${conversationId}`;
  }
}

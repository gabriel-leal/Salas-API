import { ArgumentsHost, Catch, HttpException } from '@nestjs/common';
import { WsException } from '@nestjs/websockets';
import type { WsExceptionFilter } from '@nestjs/common';
import type { Socket } from 'socket.io';

@Catch(HttpException, WsException)
export class RoomsWsFilter implements WsExceptionFilter {
  catch(exception: HttpException | WsException, host: ArgumentsHost) {
    const error =
      exception instanceof HttpException
        ? exception.getResponse()
        : exception.getError();
    const message =
      typeof error === 'string'
        ? error
        : ((error as { message?: unknown }).message ?? 'Dados inválidos.');
    host
      .switchToWs()
      .getClient<Socket>()
      .emit('exception', { status: 'error', message });
  }
}

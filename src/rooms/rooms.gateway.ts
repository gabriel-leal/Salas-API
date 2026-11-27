import { UseFilters, UsePipes, ValidationPipe } from '@nestjs/common';
import {
  ConnectedSocket,
  MessageBody,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import type { OnGatewayDisconnect } from '@nestjs/websockets';
import type { Namespace, Socket } from 'socket.io';
import { CreateRoomDto } from './dto/create-room.dto.js';
import { JoinRoomDto, ReadyDto, RoomIdDto } from './dto/room-events.dto.js';
import { RoomsService } from './rooms.service.js';
import type { RoomState } from './rooms.service.js';
import { RoomsWsFilter } from './rooms-ws.filter.js';

@WebSocketGateway({ namespace: '/rooms' })
@UseFilters(new RoomsWsFilter())
@UsePipes(
  new ValidationPipe({
    transform: true,
    whitelist: true,
    forbidNonWhitelisted: true,
  }),
)
export class RoomsGateway implements OnGatewayDisconnect {
  @WebSocketServer()
  server: Namespace;

  constructor(private readonly rooms: RoomsService) {}

  @SubscribeMessage('room:create')
  create(@MessageBody() dto: CreateRoomDto) {
    return this.rooms.create(dto);
  }

  @SubscribeMessage('room:list')
  list() {
    return this.rooms.list();
  }

  @SubscribeMessage('room:join')
  async join(
    @ConnectedSocket() client: Socket,
    @MessageBody() dto: JoinRoomDto,
  ) {
    const room = await this.rooms.findRoom(dto.roomId);
    // A disconnect may happen while the database lookup is in flight.
    if (!client.connected) return;
    const state = this.rooms.join(room, client.id, dto.playerName);
    // This demo uses Socket.IO's synchronous in-memory adapter (one process).
    void client.join(this.channel(room.id));
    this.broadcast(state);
    this.broadcastOccupancy(state);
    return state;
  }

  @SubscribeMessage('room:leave')
  leave(@ConnectedSocket() client: Socket, @MessageBody() dto: RoomIdDto) {
    const state = this.rooms.leave(client.id, dto.roomId);
    if (state) {
      void client.leave(this.channel(dto.roomId));
      this.broadcast(state);
      this.broadcastOccupancy(state);
    }
    return { left: Boolean(state) };
  }

  @SubscribeMessage('player:ready')
  ready(@ConnectedSocket() client: Socket, @MessageBody() dto: ReadyDto) {
    const state = this.rooms.ready(dto.roomId, client.id, dto.ready);
    this.broadcast(state);
    return state;
  }

  @SubscribeMessage('game:start')
  start(@ConnectedSocket() client: Socket, @MessageBody() dto: RoomIdDto) {
    const state = this.rooms.start(dto.roomId, client.id);
    this.broadcast(state);
    this.server.to(this.channel(state.id)).emit('game:started', state);
    return state;
  }

  handleDisconnect(client: Socket) {
    const state = this.rooms.leave(client.id);
    if (state) {
      this.broadcast(state);
      this.broadcastOccupancy(state);
    }
  }

  private broadcast(state: RoomState) {
    this.server.to(this.channel(state.id)).emit('room:updated', state);
  }

  private broadcastOccupancy(state: RoomState) {
    this.server.emit('lobby:room-occupancy', {
      id: state.id,
      name: state.name,
      playerCount: state.players.length,
      maxPlayers: state.maxPlayers,
    });
  }

  private channel(id: string) {
    return `game-room:${id}`;
  }
}

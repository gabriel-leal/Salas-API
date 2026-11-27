import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { CreateRoomDto } from './dto/create-room.dto.js';
import { Room } from './entities/room.entity.js';

export interface Player {
  id: string;
  name: string;
  ready: boolean;
}
interface Session {
  room: Room;
  hostId: string | null;
  status: 'waiting' | 'playing';
  players: Map<string, Player>;
}
export interface RoomState {
  id: string;
  name: string;
  maxPlayers: number;
  hostId: string | null;
  status: 'waiting' | 'playing';
  players: Player[];
}

@Injectable()
export class RoomsService {
  // Live sessions belong to this process. A restart clears players and matches.
  private readonly sessions = new Map<string, Session>();
  private readonly membership = new Map<string, string>();

  constructor(
    @InjectRepository(Room) private readonly rooms: Repository<Room>,
  ) {}

  async create(dto: CreateRoomDto) {
    const room = await this.rooms.save(this.rooms.create(dto));
    return this.snapshot(room);
  }

  async list() {
    return (await this.rooms.find({ order: { name: 'ASC' } })).map((room) =>
      this.snapshot(room),
    );
  }

  async findRoom(id: string) {
    const room = await this.rooms.findOneBy({ id });
    if (!room) throw new NotFoundException('Sala não encontrada.');
    return room;
  }

  async get(id: string) {
    return this.snapshot(await this.findRoom(id));
  }

  // No awaits between checking capacity and adding a player: joins are atomic
  // within one Node process, even when clients compete for the last slot.
  join(room: Room, playerId: string, name: string) {
    const previous = this.membership.get(playerId);
    if (previous && previous !== room.id)
      throw new ConflictException('Saia da sala atual primeiro.');
    const session = this.session(room);
    if (session.players.has(playerId)) return this.snapshot(room);
    if (session.status !== 'waiting')
      throw new ConflictException('A partida já começou.');
    if (session.players.size >= room.maxPlayers)
      throw new ConflictException('Sala cheia.');
    session.players.set(playerId, { id: playerId, name, ready: false });
    session.hostId ??= playerId;
    this.membership.set(playerId, room.id);
    return this.snapshot(room);
  }

  leave(playerId: string, roomId?: string): RoomState | undefined {
    const id = this.membership.get(playerId);
    if (!id || (roomId && id !== roomId)) return undefined;
    const session = this.sessions.get(id)!;
    session.players.delete(playerId);
    this.membership.delete(playerId);
    if (session.hostId === playerId)
      session.hostId = session.players.keys().next().value ?? null;
    // A match with fewer than two connected players returns to the lobby.
    if (session.players.size < 2) {
      session.status = 'waiting';
      for (const player of session.players.values()) player.ready = false;
    }
    const state = this.snapshot(session.room);
    if (session.players.size === 0) this.sessions.delete(id);
    return state;
  }

  ready(roomId: string, playerId: string, ready: boolean) {
    const session = this.memberSession(roomId, playerId);
    if (session.status !== 'waiting')
      throw new ConflictException('A partida já começou.');
    session.players.get(playerId)!.ready = ready;
    return this.snapshot(session.room);
  }

  start(roomId: string, playerId: string) {
    const session = this.memberSession(roomId, playerId);
    if (session.hostId !== playerId)
      throw new ForbiddenException('Somente o anfitrião pode iniciar.');
    if (session.status !== 'waiting')
      throw new ConflictException('A partida já começou.');
    if (
      session.players.size < 2 ||
      [...session.players.values()].some((player) => !player.ready)
    ) {
      throw new ConflictException(
        'São necessários ao menos dois jogadores, todos prontos.',
      );
    }
    session.status = 'playing';
    return this.snapshot(session.room);
  }

  private memberSession(roomId: string, playerId: string) {
    if (this.membership.get(playerId) !== roomId)
      throw new ForbiddenException('Entre na sala primeiro.');
    return this.sessions.get(roomId)!;
  }

  private session(room: Room) {
    let session = this.sessions.get(room.id);
    if (!session) {
      session = { room, hostId: null, status: 'waiting', players: new Map() };
      this.sessions.set(room.id, session);
    }
    return session;
  }

  private snapshot(room: Room): RoomState {
    const session = this.sessions.get(room.id);
    return {
      id: room.id,
      name: room.name,
      maxPlayers: room.maxPlayers,
      hostId: session?.hostId ?? null,
      status: session?.status ?? 'waiting',
      players: [...(session?.players.values() ?? [])].map((player) => ({
        ...player,
      })),
    };
  }
}

import { Transform } from 'class-transformer';
import { IsBoolean, IsString, IsUUID, Length } from 'class-validator';

export class RoomIdDto {
  @IsUUID('4')
  roomId: string;
}

export class JoinRoomDto extends RoomIdDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Length(1, 30)
  playerName: string;
}

export class ReadyDto extends RoomIdDto {
  @IsBoolean()
  ready: boolean;
}

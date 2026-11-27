import { Column, Entity, PrimaryColumn } from 'typeorm';
import { randomUUID } from 'node:crypto';

@Entity('rooms')
export class Room {
  @PrimaryColumn()
  id: string = randomUUID();

  @Column()
  name: string;

  @Column({ type: 'integer' })
  maxPlayers: number;
}

import { DataSource, type DataSourceOptions } from 'typeorm';
import { Room } from '../rooms/entities/room.entity.js';
import { InitialWageringSchema1764330000000 } from './migrations/1764330000000-InitialWageringSchema.js';
import { WagerReplaySnapshot1764330100000 } from './migrations/1764330100000-WagerReplaySnapshot.js';
import { PendingReferenceRetry1764330200000 } from './migrations/1764330200000-PendingReferenceRetry.js';
import { OutboxAggregateOrderingIndex1764330300000 } from './migrations/1764330300000-OutboxAggregateOrderingIndex.js';

export const postgresOptions: DataSourceOptions = {
  type: 'postgres',
  url: process.env.DATABASE_URL ?? 'postgres://salas:localdev@localhost:5432/salas_api',
  entities: [Room],
  migrations: [
    InitialWageringSchema1764330000000,
    WagerReplaySnapshot1764330100000,
    PendingReferenceRetry1764330200000,
    OutboxAggregateOrderingIndex1764330300000,
  ],
  migrationsTableName: 'schema_migrations',
  migrationsRun: process.env.TYPEORM_MIGRATIONS_RUN === 'true',
  synchronize: false,
};

const dataSource = new DataSource(postgresOptions);
export default dataSource;

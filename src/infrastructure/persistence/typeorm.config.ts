import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DataSourceOptions } from 'typeorm';

export function createTypeOrmOptions(): DataSourceOptions {
  return {
    type: 'mysql',
    host: required('ORCHESTRATION_MYSQL_HOST', 'MYSQL_HOST'),
    port: numberEnvironment(
      process.env.ORCHESTRATION_MYSQL_PORT || process.env.MYSQL_PORT,
      3306,
    ),
    username: required('ORCHESTRATION_MYSQL_USER', 'MYSQL_USER'),
    password: required('ORCHESTRATION_MYSQL_PASSWORD', 'MYSQL_PASSWORD'),
    database: required('ORCHESTRATION_MYSQL_DATABASE', 'MYSQL_DATABASE'),
    charset: 'utf8mb4',
    timezone: 'Z',
    entities: [resolve(__dirname, 'entities/*{.ts,.js}')],
    migrations: [resolve(__dirname, 'migrations/*{.ts,.js}')],
    migrationsTableName: 'orchestration_typeorm_migrations',
    synchronize: false,
    migrationsRun: false,
    logging: readBoolean(process.env.TYPEORM_LOGGING, false),
    ssl: readBoolean(process.env.MYSQL_SSL, false)
      ? {
          rejectUnauthorized: true,
          ...(process.env.MYSQL_SSL_CA
            ? {
                ca: requireCa(process.env.MYSQL_SSL_CA),
              }
            : {}),
        }
      : undefined,
    extra: {
      connectionLimit: numberEnvironment(process.env.MYSQL_POOL_SIZE, 10),
    },
  };
}

function required(primary: string, fallback: string) {
  const value = process.env[primary]?.trim() || process.env[fallback]?.trim();
  if (!value) {
    throw new Error(
      `Missing required environment variable: ${primary} or ${fallback}`,
    );
  }
  return value;
}

function numberEnvironment(value: string | undefined, fallback: number) {
  if (!value?.trim()) {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error('Database numeric environment value must be positive');
  }
  return parsed;
}

function readBoolean(value: string | undefined, fallback: boolean) {
  if (value === undefined) {
    return fallback;
  }
  return ['true', '1', 'yes', 'required'].includes(value.trim().toLowerCase());
}

function requireCa(path: string) {
  return readFileSync(resolve(process.cwd(), path), 'utf8');
}

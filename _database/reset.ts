import fs from 'fs';
import path from 'path';
import pkg from 'pg';
import 'dotenv/config';
import { rawPool, backendRoleName } from '../_lib/db.ts';

const { Pool } = pkg;

const roleName = backendRoleName;

async function dropRoleFromAllDatabases() {
    const url = new URL(process.env.DATABASE_URL!);

    const adminPool = new Pool({
        host: url.hostname,
        port: Number(url.port) || 5432,
        user: url.username,
        password: url.password,
        database: 'postgres',
        ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: true } : false,
    });

    try {
        const roleExists = await adminPool.query(`
            SELECT 1
            FROM pg_roles
            WHERE rolname = $1
        `,
            [
                roleName
            ]
        );

        if ((roleExists.rowCount ?? 0) === 0) return;

        // Lista todos os bancos do cluster onde a role ainda tem objetos
        const { rows: databases } = await adminPool.query<{ datname: string }>(`
            SELECT DISTINCT d.datname
            FROM pg_database d
            JOIN pg_shdepend s ON s.dbid = d.oid
            WHERE s.refobjid = (
                SELECT oid
                FROM pg_roles
                WHERE rolname = $1
            )
            AND d.datistemplate = false
        `, [roleName]);

        for (const { datname } of databases) {
            const dbPool = new Pool({
                host: url.hostname,
                port: Number(url.port) || 5432,
                user: url.username,
                password: url.password,
                database: datname,
                ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: true } : false,
            });

            try {
                await dbPool.query(`REVOKE ALL ON SCHEMA public FROM ${roleName}`);
                await dbPool.query(`REASSIGN OWNED BY ${roleName} TO CURRENT_USER`);
                await dbPool.query(`DROP OWNED BY ${roleName}`);
                console.log(`↷ Cleaned "${roleName}" from database "${datname}"`);
            } catch (err) {
                console.warn(`⚠️  Could not clean "${datname}": ${err instanceof Error ? err.message : err}`);
            } finally {
                await dbPool.end();
            }
        }

        await adminPool.query(`DROP ROLE ${roleName}`);
        console.log(`↷ Role "${roleName}" dropped.`);

    } finally {
        await adminPool.end();
    }
}

async function dropDatabase() {
    const url = new URL(process.env.DATABASE_URL!);
    const dbName = decodeURIComponent(url.pathname.slice(1)); // já validado pelo db.ts

    await rawPool.end(); // DROP DATABASE falha com conexões abertas

    const adminPool = new Pool({
        host: url.hostname,
        port: Number(url.port) || 5432,
        user: url.username,
        password: url.password,
        database: 'postgres',
        ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: true } : false,
    });

    try {
        await adminPool.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
        console.log(`↷ Database "${dbName}" dropped.`);
    } finally {
        await adminPool.end();
    }
}

async function resetDatabase() {
    // Trava de segurança: reset/drop só rodam no ambiente local, com opt-in explícito.
    // ALLOW_DB_RESET=true deve existir apenas no .env local — nunca nas variáveis de produção (Vercel etc.).
    if (process.env.NODE_ENV === 'production' || process.env.ALLOW_DB_RESET !== 'true') {
        console.error('❌ Reset/drop blocked. Set ALLOW_DB_RESET=true in your local .env (never in production).');
        process.exit(1);
    }

    const isDrop = process.argv.includes('--drop-database');

    try {
        const target = new URL(process.env.DATABASE_URL!);
        console.log(`${isDrop ? '⚠️  Starting database drop' : '⚠️  Starting database reset'} → ${target.hostname}${target.pathname}`);

        if (isDrop) {
            await dropDatabase();
        } else {
            const resetFile = path.join(
                process.cwd(),
                '_database',
                'migrations',
                '000_reset.sql'
            );

            if (!fs.existsSync(resetFile)) {
                throw new Error('Reset file 000_reset.sql not found.');
            }

            const rawSql = fs.readFileSync(resetFile, 'utf8');
            const sql = rawSql.replaceAll('__ROLE_NAME__', roleName);

            await rawPool.query(sql);
        }

        await dropRoleFromAllDatabases();

        console.log(isDrop ? '✅ Database dropped successfully.' : '✅ Database reset successfully.');
        process.exit(0);

    } catch (err) {
        console.error(isDrop ? '❌ Database drop failed.' : '❌ Database reset failed.');
        console.error(err instanceof Error ? err.message : err);
        process.exit(1);
    }
}

await resetDatabase();
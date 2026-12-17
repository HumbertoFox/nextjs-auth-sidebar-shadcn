import pkg from 'pg';
import 'dotenv/config';
const { Pool } = pkg;

const isProduction = process.env.NODE_ENV === 'production';
const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) throw new Error('❌ DATABASE_URL not defined in .env');

const dbName = decodeURIComponent(new URL(DATABASE_URL).pathname.slice(1));
const roleName = `${dbName}_backend_role`;

// O nome da role é usado como identificador SQL SEM aspas (SET ROLE, CREATE ROLE, GRANT...).
// Maiúsculas, hífen ou espaço mudariam o nome (o Postgres converte para minúsculas) ou quebrariam o SQL,
// e o app acabaria rodando sem a role. Por isso exigimos um identificador seguro e falhamos cedo.
if (!/^[a-z_][a-z0-9_]*$/.test(roleName) || roleName.length > 63) {
    throw new Error(
        `❌ Invalid backend role name "${roleName}". The database name in DATABASE_URL must use only ` +
        `lowercase letters, digits and underscores (role name up to 63 characters).`
    );
}

export const backendRoleName = roleName;

// Substitui sslmode=require por verify-full para evitar aviso de deprecação do pg
const connectionString = isProduction ? DATABASE_URL.replace('sslmode=require', 'sslmode=verify-full') : DATABASE_URL;

const basePool = new Pool({
    connectionString,
    ssl: isProduction && process.env.DB_SSL !== 'false' ? { rejectUnauthorized: true } : false,
});

// Pool "cru" — sem SET ROLE, para uso exclusivo em scripts de migrate/admin.
// Roda como o usuário dono do banco (quem tem permissão de CREATE no schema).
export const rawPool = basePool;

// Interface mínima compatível com pool customizado e PoolClient do pg.
// Use QueryExecutor nos repositórios no lugar de Pool | PoolClient.
export interface QueryExecutor {
    query<T extends pkg.QueryResultRow = pkg.QueryResultRow>(
        text: string | pkg.QueryConfig<unknown[]>,
        values?: unknown[]
    ): Promise<pkg.QueryResult<T>>;
};

// Cache apenas de resultado DEFINITIVO (a role existe / não existe).
// Erro de consulta NUNCA é cacheado: uma falha momentânea não pode desligar a role até reiniciar o processo.
let backendRoleExists: boolean | null = null;
let warnedMissingRole = false;

async function resolveBackendRole(client: pkg.PoolClient): Promise<boolean> {
    if (backendRoleExists !== null) return backendRoleExists;

    // Sem try/catch: se a consulta falhar, o erro propaga e a requisição falha (fail-closed).
    const res = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [roleName]);
    backendRoleExists = (res.rowCount ?? 0) > 0;

    return backendRoleExists;
}

// Aplica a role de menor privilégio na conexão.
// - Produção: se a role não existir ou o SET ROLE falhar, LANÇA ERRO. Nunca roda como dono do banco.
// - Desenvolvimento: sem a role (banco ainda não migrado) segue com aviso; SET ROLE com falha também lança.
async function applyBackendRole(client: pkg.PoolClient): Promise<void> {
    const roleExists = await resolveBackendRole(client);

    if (!roleExists) {
        if (isProduction) {
            throw new Error(`Backend role "${roleName}" not found. Run the database migrations before starting the app.`);
        }
        if (!warnedMissingRole) {
            console.warn(`⚠️  Role "${roleName}" not found — running WITHOUT least-privilege role (dev only). Run db:migrate.`);
            warnedMissingRole = true;
        }
        return;
    }

    await client.query(`SET ROLE ${roleName}`);
}

// Abre um client do basePool com SET ROLE aplicado, para uso em transações
// manuais (BEGIN/COMMIT/ROLLBACK) no código de aplicação.
export async function getTransactionClient(): Promise<pkg.PoolClient> {
    const client = await basePool.connect();

    try {
        await applyBackendRole(client);
    } catch (error) {
        client.release(true); // descarta a conexão (estado de role incerto)
        throw error;
    }

    return client;
}

// Pool padrão da aplicação — aplica SET ROLE em cada query.
// Use este pool em todo código de aplicação (rotas, serviços, etc.).
const pool: QueryExecutor = {
    async query<T extends pkg.QueryResultRow = pkg.QueryResultRow>(
        text: string | pkg.QueryConfig<unknown[]>,
        values?: unknown[]
    ): Promise<pkg.QueryResult<T>> {
        const client = await basePool.connect();
        try {
            await applyBackendRole(client);
            return values
                ? await client.query<T>(text as string, values)
                : await client.query<T>(text as string);
        } finally {
            client.release();
        }
    },
};

export default pool;
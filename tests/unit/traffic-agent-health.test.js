import { describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '../../functions/services/traffic-service.js';
import { handleTrafficAgentHealth } from '../../functions/modules/traffic/traffic-agent-handler.js';

const TOKEN = 'unit-test-agent-token-0123456789-abcdef';
const AGENT_ID = 'agent_health_test';
const SOURCE_ID = 'source_health_test';

async function createEnv({ enabled = 1, sources = [{ id: SOURCE_ID }] } = {}) {
    const tokenHash = await sha256Hex(TOKEN);
    const statements = [];
    const batch = vi.fn();
    const db = {
        statements,
        batch,
        prepare(sql) {
            statements.push(sql);
            return {
                bind() {
                    if (sql.includes('FROM traffic_agents')) {
                        return {
                            first: async () => ({
                                id: AGENT_ID,
                                token_hash: tokenHash,
                                enabled,
                            }),
                        };
                    }
                    if (sql.includes('FROM traffic_sources')) {
                        return {
                            all: async () => ({ results: sources }),
                        };
                    }
                    throw new Error('Unexpected SQL statement.');
                },
            };
        },
    };
    return { MISUB_DB: db, db };
}

function makeRequest({ token = TOKEN, method = 'GET', agentId = AGENT_ID } = {}) {
    return new Request(
        `https://misub.example.test/api/traffic/v1/health?agent_id=${encodeURIComponent(agentId)}`,
        {
            method,
            headers: token ? { Authorization: `Bearer ${token}` } : {},
        }
    );
}

describe('Traffic Agent read-only health preflight', () => {
    it('authenticates the Agent and returns enabled source IDs without writes', async () => {
        const env = await createEnv();
        const response = await handleTrafficAgentHealth(makeRequest(), env);
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body).toMatchObject({
            success: true,
            status: 'ready',
            agent_id: AGENT_ID,
            enabled_source_ids: [SOURCE_ID],
        });
        expect(response.headers.get('Cache-Control')).toContain('no-store');
        expect(env.db.batch).not.toHaveBeenCalled();
        expect(env.db.statements.every((sql) => !/\\b(INSERT|UPDATE|DELETE)\\b/i.test(sql))).toBe(true);
    });

    it('rejects a missing bearer token without querying D1', async () => {
        const env = await createEnv();
        const response = await handleTrafficAgentHealth(makeRequest({ token: '' }), env);
        const body = await response.json();

        expect(response.status).toBe(401);
        expect(body.code).toBe('UNAUTHORIZED');
        expect(env.db.statements).toHaveLength(0);
    });

    it('rejects an incorrect bearer token', async () => {
        const env = await createEnv();
        const response = await handleTrafficAgentHealth(
            makeRequest({ token: 'incorrect-agent-token-0123456789-abcdef' }),
            env
        );
        const body = await response.json();

        expect(response.status).toBe(401);
        expect(body.code).toBe('UNAUTHORIZED');
        expect(env.db.batch).not.toHaveBeenCalled();
    });

    it('rejects a disabled Agent', async () => {
        const env = await createEnv({ enabled: 0 });
        const response = await handleTrafficAgentHealth(makeRequest(), env);
        const body = await response.json();

        expect(response.status).toBe(401);
        expect(body.code).toBe('AGENT_REVOKED');
        expect(env.db.batch).not.toHaveBeenCalled();
    });

    it('rejects an Agent whose account has no enabled sources', async () => {
        const env = await createEnv({ sources: [] });
        const response = await handleTrafficAgentHealth(makeRequest(), env);
        const body = await response.json();

        expect(response.status).toBe(403);
        expect(body.code).toBe('SOURCE_NOT_ALLOWED');
        expect(env.db.batch).not.toHaveBeenCalled();
    });

    it('rejects non-GET requests', async () => {
        const env = await createEnv();
        const response = await handleTrafficAgentHealth(makeRequest({ method: 'POST' }), env);
        const body = await response.json();

        expect(response.status).toBe(405);
        expect(body.code).toBe('METHOD_NOT_ALLOWED');
        expect(env.db.statements).toHaveLength(0);
    });
});

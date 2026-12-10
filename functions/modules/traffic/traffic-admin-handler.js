import {
    createTrafficId,
    getTrafficAccountDetails,
    getTrafficDatabase,
    sha256Hex,
    TrafficServiceError,
    safeTrafficBytes,
} from '../../services/traffic-service.js';
import { createJsonResponse, readJsonWithLimit } from '../utils.js';

function jsonError(message, status = 400, code = 'INVALID_REQUEST') {
    return createJsonResponse({ success: false, error: message, code }, status);
}

async function readBody(request) {
    try {
        return await readJsonWithLimit(request, 64 * 1024);
    } catch (error) {
        throw new TrafficServiceError(
            error?.status === 413 ? 'Request body too large.' : 'Invalid JSON body.',
            error?.status || 400,
            'INVALID_BODY'
        );
    }
}

function createToken() {
    const random = new Uint8Array(32);
    crypto.getRandomValues(random);
    let binary = '';
    random.forEach((byte) => (binary += String.fromCharCode(byte)));
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function ensureProfileExists(db, profileId) {
    const row = await db
        .prepare('SELECT data FROM profiles WHERE id = ? LIMIT 1')
        .bind(profileId)
        .first();
    if (!row?.data) {
        throw new TrafficServiceError(
            'Profile was not found in D1. Enable MiSub D1 storage before creating a traffic account.',
            404,
            'PROFILE_NOT_FOUND'
        );
    }
    try {
        const profile = JSON.parse(row.data);
        if (!profile || profile.id !== profileId) throw new Error('Invalid profile row.');
    } catch {
        throw new TrafficServiceError('Profile data is invalid in D1.', 500, 'PROFILE_DATA_INVALID');
    }
}

async function handleAccountCollection(request, env) {
    const db = getTrafficDatabase(env);
    if (request.method === 'GET') {
        const profileId = new URL(request.url).searchParams.get('profileId') || '';
        if (!profileId) return jsonError('profileId is required.', 400);
        const account = await getTrafficAccountDetails(env, profileId);
        return createJsonResponse({ success: true, account });
    }
    if (request.method !== 'POST') {
        return jsonError('Method Not Allowed', 405, 'METHOD_NOT_ALLOWED');
    }

    const body = await readBody(request);
    const profileId = typeof body.profileId === 'string' ? body.profileId.trim() : '';
    if (!profileId || profileId.length > 120) return jsonError('Invalid profileId.', 400);
    const totalBytes = safeTrafficBytes(body.totalBytes, 'totalBytes');
    await ensureProfileExists(db, profileId);

    const existing = await db
        .prepare('SELECT id FROM traffic_accounts WHERE profile_id = ? LIMIT 1')
        .bind(profileId)
        .first();

    let accountId = existing?.id;
    if (accountId) {
        await db
            .prepare(
                `UPDATE traffic_accounts SET total_bytes = ?, enabled = 1, updated_at = ?
                 WHERE id = ?`
            )
            .bind(totalBytes, new Date().toISOString(), accountId)
            .run();
    } else {
        accountId = createTrafficId('acct');
        await db
            .prepare(
                `INSERT INTO traffic_accounts (id, profile_id, total_bytes, enabled)
                 VALUES (?, ?, ?, 1)`
            )
            .bind(accountId, profileId, totalBytes)
            .run();
    }

    return createJsonResponse({
        success: true,
        account: await getTrafficAccountDetails(env, profileId),
    });
}

async function handleAccountItem(request, env, accountId) {
    const db = getTrafficDatabase(env);
    const account = await db
        .prepare('SELECT id, profile_id FROM traffic_accounts WHERE id = ? LIMIT 1')
        .bind(accountId)
        .first();
    if (!account) return jsonError('Traffic account not found.', 404, 'ACCOUNT_NOT_FOUND');

    if (request.method === 'GET') {
        return createJsonResponse({
            success: true,
            account: await getTrafficAccountDetails(env, account.profile_id),
        });
    }
    if (request.method !== 'PUT') {
        return jsonError('Method Not Allowed', 405, 'METHOD_NOT_ALLOWED');
    }

    const body = await readBody(request);
    const totalBytes = safeTrafficBytes(body.totalBytes, 'totalBytes');
    const enabled =
        body.enabled === undefined ? 1 : body.enabled === true ? 1 : body.enabled === false ? 0 : null;
    if (enabled === null) return jsonError('enabled must be a boolean.', 400);
    await db
        .prepare(
            `UPDATE traffic_accounts
             SET total_bytes = ?, enabled = ?, updated_at = ?
             WHERE id = ?`
        )
        .bind(totalBytes, enabled, new Date().toISOString(), accountId)
        .run();

    return createJsonResponse({
        success: true,
        account: await getTrafficAccountDetails(env, account.profile_id),
    });
}

async function handleCreateAgent(request, env) {
    if (request.method !== 'POST') {
        return jsonError('Method Not Allowed', 405, 'METHOD_NOT_ALLOWED');
    }
    const body = await readBody(request);
    const accountId = typeof body.accountId === 'string' ? body.accountId.trim() : '';
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const sourceLabel = typeof body.sourceLabel === 'string' ? body.sourceLabel.trim() : '';
    const adapterType = body.adapterType || 'xray';

    if (!accountId || !name || !sourceLabel || name.length > 80 || sourceLabel.length > 120) {
        return jsonError('accountId, name and sourceLabel are required.', 400);
    }
    if (adapterType !== 'xray') {
        return jsonError('Only the xray adapter is enabled in this release.', 400);
    }

    const db = getTrafficDatabase(env);
    const duplicateName = await db
        .prepare('SELECT id FROM traffic_agents WHERE name = ? COLLATE NOCASE AND enabled = 1 LIMIT 1')
        .bind(name)
        .first();
    if (duplicateName) {
        return jsonError(
            'An enabled Agent with this name already exists. Use the existing Agent or disable it before replacement.',
            409,
            'AGENT_NAME_EXISTS'
        );
    }

    const account = await db
        .prepare('SELECT id FROM traffic_accounts WHERE id = ? AND enabled = 1 LIMIT 1')
        .bind(accountId)
        .first();
    if (!account) return jsonError('Enabled traffic account not found.', 404, 'ACCOUNT_NOT_FOUND');

    const agentId = createTrafficId('agent');
    const sourceId = createTrafficId('src');
    const token = createToken();
    const tokenHash = await sha256Hex(token);
    const now = new Date().toISOString();

    try {
        await db.batch([
            db
                .prepare(
                    `INSERT INTO traffic_agents
                        (id, name, adapter_type, token_hash, enabled, last_sequence, created_at, updated_at)
                     VALUES (?, ?, ?, ?, 1, 0, ?, ?)`
                )
                .bind(agentId, name, adapterType, tokenHash, now, now),
            db
                .prepare(
                    `INSERT INTO traffic_sources
                        (id, agent_id, account_id, label, enabled, created_at, updated_at)
                     VALUES (?, ?, ?, ?, 1, ?, ?)`
                )
                .bind(sourceId, agentId, accountId, sourceLabel, now, now),
        ]);
    } catch (error) {
        const concurrentDuplicate = await db
            .prepare('SELECT id FROM traffic_agents WHERE name = ? COLLATE NOCASE AND enabled = 1 LIMIT 1')
            .bind(name)
            .first()
            .catch(() => null);
        if (concurrentDuplicate) {
            return jsonError(
                'An enabled Agent with this name already exists. Use the existing Agent or disable it before replacement.',
                409,
                'AGENT_NAME_EXISTS'
            );
        }
        console.error('[Traffic Admin] Agent registration failed:', error?.message || 'database error');
        return jsonError('Agent registration failed.', 503, 'AGENT_CREATE_FAILED');
    }

    return createJsonResponse({
        success: true,
        agent: { id: agentId, name, adapterType, enabled: true },
        source: { id: sourceId, label: sourceLabel },
        token,
        reportPath: '/api/traffic/v1/report',
    });
}

async function handleDisableAgent(request, env, agentId) {
    if (request.method !== 'DELETE') {
        return jsonError('Method Not Allowed', 405, 'METHOD_NOT_ALLOWED');
    }
    const db = getTrafficDatabase(env);
    await db
        .prepare(
            `UPDATE traffic_agents SET enabled = 0, updated_at = ?
             WHERE id = ?`
        )
        .bind(new Date().toISOString(), agentId)
        .run();
    return createJsonResponse({ success: true, disabled: true });
}

export async function handleTrafficAdminRequest(request, env) {
    const path = new URL(request.url).pathname.replace(/^\/api/, '');
    try {
        if (path === '/traffic/accounts') return await handleAccountCollection(request, env);

        if (path === '/traffic/agents') {
            if (request.method !== 'GET') return await handleCreateAgent(request, env);
            const accountId = new URL(request.url).searchParams.get('accountId') || '';
            if (!accountId) return jsonError('accountId is required.', 400);
            const db = getTrafficDatabase(env);
            const result = await db
                .prepare(
                    `SELECT a.id, a.name, a.adapter_type, a.enabled, a.last_seen_at,
                            s.id AS source_id, s.label AS source_label, s.enabled AS source_enabled
                     FROM traffic_agents a
                     INNER JOIN traffic_sources s ON s.agent_id = a.id
                     WHERE s.account_id = ? ORDER BY a.name, s.label`
                )
                .bind(accountId)
                .all();
            return createJsonResponse({ success: true, agents: result?.results || [] });
        }

        const accountMatch = path.match(/^\/traffic\/accounts\/([^/]+)$/);
        if (accountMatch) {
            return await handleAccountItem(request, env, decodeURIComponent(accountMatch[1]));
        }

        const agentMatch = path.match(/^\/traffic\/agents\/([^/]+)$/);
        if (agentMatch) {
            return await handleDisableAgent(request, env, decodeURIComponent(agentMatch[1]));
        }

        return jsonError('Not Found', 404, 'NOT_FOUND');
    } catch (error) {
        if (error instanceof TrafficServiceError) {
            return jsonError(error.message, error.status, error.code);
        }
        console.error('[Traffic Admin] Request failed:', error?.message || 'unknown error');
        return jsonError('Traffic management request failed.', 500, 'TRAFFIC_ADMIN_FAILED');
    }
}

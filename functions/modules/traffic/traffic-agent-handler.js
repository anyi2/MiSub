import {
    constantTimeEqual,
    getTrafficDatabase,
    safeTrafficBytes,
    sha256Hex,
    TrafficServiceError,
} from '../../services/traffic-service.js';
import { createJsonResponse, readJsonWithLimit } from '../utils.js';

function responseError(message, status, code) {
    return createJsonResponse(
        { success: false, error: message, code },
        status,
        {
            'Cache-Control': 'no-store, no-cache, must-revalidate',
            'CDN-Cache-Control': 'no-store',
            Pragma: 'no-cache',
            Expires: '0',
        }
    );
}

function getBearerToken(request) {
    const authorization = request.headers.get('Authorization') || '';
    const match = authorization.match(/^Bearer\s+([A-Za-z0-9._~-]{32,256})$/i);
    return match ? match[1] : '';
}

function validIsoDate(value) {
    return typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value));
}

export async function handleTrafficAgentReport(request, env) {
    if (request.method !== 'POST') {
        return responseError('Method Not Allowed', 405, 'METHOD_NOT_ALLOWED');
    }

    const token = getBearerToken(request);
    if (!token) return responseError('Unauthorized', 401, 'UNAUTHORIZED');

    let body;
    try {
        body = await readJsonWithLimit(request, 64 * 1024);
    } catch (error) {
        return responseError(
            error?.status === 413 ? 'Report body too large.' : 'Invalid JSON body.',
            error?.status || 400,
            'INVALID_BODY'
        );
    }

    const agentId = typeof body?.agent_id === 'string' ? body.agent_id.trim() : '';
    const sequence = body?.sequence;
    const sources = body?.sources;
    if (!agentId || agentId.length > 100) {
        return responseError('Invalid agent_id.', 400, 'INVALID_AGENT');
    }
    if (!Number.isSafeInteger(sequence) || sequence < 1) {
        return responseError('sequence must be a positive safe integer.', 400, 'INVALID_SEQUENCE');
    }
    if (!Array.isArray(sources) || sources.length < 1 || sources.length > 50) {
        return responseError('sources must contain between 1 and 50 entries.', 400, 'INVALID_SOURCES');
    }
    if (body.reported_at !== undefined && !validIsoDate(body.reported_at)) {
        return responseError('reported_at must be a valid ISO date.', 400, 'INVALID_TIMESTAMP');
    }

    const seen = new Set();
    const normalizedSources = [];
    try {
        for (const source of sources) {
            const sourceId = typeof source?.source_id === 'string' ? source.source_id.trim() : '';
            if (!sourceId || sourceId.length > 120 || seen.has(sourceId)) {
                return responseError('Invalid or duplicate source_id.', 400, 'INVALID_SOURCE_ID');
            }
            seen.add(sourceId);
            normalizedSources.push({
                sourceId,
                uploadBytes: safeTrafficBytes(source.upload_bytes, 'upload_bytes'),
                downloadBytes: safeTrafficBytes(source.download_bytes, 'download_bytes'),
            });
        }
    } catch (error) {
        if (error instanceof TrafficServiceError) {
            return responseError(error.message, error.status, error.code);
        }
        return responseError('Invalid source counters.', 400, 'INVALID_COUNTER');
    }

    let db;
    try {
        db = getTrafficDatabase(env);
    } catch (error) {
        return responseError(error.message, error.status || 503, error.code || 'D1_UNAVAILABLE');
    }

    const agent = await db
        .prepare(
            `SELECT id, token_hash, enabled, last_sequence, last_payload_hash
             FROM traffic_agents WHERE id = ? LIMIT 1`
        )
        .bind(agentId)
        .first();

    if (!agent || Number(agent.enabled) !== 1) {
        return responseError('Agent is unknown or disabled.', 401, 'AGENT_REVOKED');
    }

    const suppliedHash = await sha256Hex(token);
    if (!constantTimeEqual(suppliedHash, agent.token_hash)) {
        return responseError('Unauthorized', 401, 'UNAUTHORIZED');
    }

    const canonicalPayload = JSON.stringify({
        agent_id: agentId,
        sequence,
        sources: [...normalizedSources].sort((a, b) => a.sourceId.localeCompare(b.sourceId)),
    });
    const payloadHash = await sha256Hex(canonicalPayload);

    const lastSequence = Number(agent.last_sequence) || 0;
    if (sequence <= lastSequence) {
        if (sequence === lastSequence && constantTimeEqual(agent.last_payload_hash, payloadHash)) {
            return createJsonResponse({
                success: true,
                status: 'duplicate',
                sequence,
                accepted_sources: 0,
            });
        }
        if (sequence === lastSequence) {
            return responseError(
                'An Agent sequence cannot be reused with a different report payload.',
                409,
                'SEQUENCE_REUSED'
            );
        }
        return responseError('Report sequence is stale.', 409, 'STALE_SEQUENCE');
    }

    const sourceIds = normalizedSources.map((source) => source.sourceId);
    const placeholders = sourceIds.map(() => '?').join(',');
    const sourceResult = await db
        .prepare(
            `SELECT s.id
             FROM traffic_sources s
             INNER JOIN traffic_accounts a ON a.id = s.account_id AND a.enabled = 1
             WHERE s.agent_id = ? AND s.enabled = 1 AND s.id IN (${placeholders})`
        )
        .bind(agentId, ...sourceIds)
        .all();
    const allowedIds = new Set((sourceResult?.results || []).map((row) => row.id));
    if (allowedIds.size !== sourceIds.length) {
        return responseError(
            'One or more sources are not enabled for this agent.',
            403,
            'SOURCE_NOT_ALLOWED'
        );
    }

    const receivedAt = new Date().toISOString();

    const statements = [
        db
            .prepare(
                `UPDATE traffic_agents
                 SET last_sequence = ?, last_payload_hash = ?, last_seen_at = ?, updated_at = ?
                 WHERE id = ? AND enabled = 1 AND last_sequence < ?`
            )
            .bind(sequence, payloadHash, receivedAt, receivedAt, agentId, sequence),
        ...normalizedSources.map((source) =>
            db
                .prepare(
                    `INSERT INTO traffic_usage
                        (agent_id, source_id, upload_bytes, download_bytes, sequence, reported_at)
                     SELECT ?, ?, ?, ?, ?, ?
                     WHERE EXISTS (
                         SELECT 1 FROM traffic_agents
                         WHERE id = ? AND enabled = 1
                           AND last_sequence = ? AND last_payload_hash = ?
                     )
                     ON CONFLICT(agent_id, source_id) DO UPDATE SET
                        upload_bytes = excluded.upload_bytes,
                        download_bytes = excluded.download_bytes,
                        sequence = excluded.sequence,
                        reported_at = excluded.reported_at
                     WHERE excluded.sequence > traffic_usage.sequence`
                )
                .bind(
                    agentId,
                    source.sourceId,
                    source.uploadBytes,
                    source.downloadBytes,
                    sequence,
                    receivedAt,
                    agentId,
                    sequence,
                    payloadHash
                )
        ),
    ];

    try {
        await db.batch(statements);
    } catch (error) {
        const latest = await db
            .prepare(
                `SELECT last_sequence, last_payload_hash FROM traffic_agents
                 WHERE id = ? LIMIT 1`
            )
            .bind(agentId)
            .first()
            .catch(() => null);
        if (
            Number(latest?.last_sequence) === sequence &&
            constantTimeEqual(latest?.last_payload_hash, payloadHash)
        ) {
            return createJsonResponse({
                success: true,
                status: 'duplicate',
                sequence,
                accepted_sources: 0,
            });
        }
        if (Number(latest?.last_sequence) === sequence) {
            return responseError(
                'An Agent sequence cannot be reused with a different report payload.',
                409,
                'SEQUENCE_REUSED'
            );
        }
        console.error('[Traffic Agent] Report transaction failed:', error?.message || 'database error');
        return responseError('Report could not be stored.', 503, 'REPORT_STORE_FAILED');
    }

    const latest = await db
        .prepare(
            `SELECT enabled, last_sequence, last_payload_hash
             FROM traffic_agents WHERE id = ? LIMIT 1`
        )
        .bind(agentId)
        .first();

    if (!latest || Number(latest.enabled) !== 1) {
        return responseError('Agent was disabled while processing the report.', 401, 'AGENT_REVOKED');
    }
    if (Number(latest.last_sequence) > sequence) {
        return responseError('A newer Agent report was already accepted.', 409, 'STALE_SEQUENCE');
    }
    if (
        Number(latest.last_sequence) !== sequence ||
        !constantTimeEqual(latest.last_payload_hash, payloadHash)
    ) {
        return responseError(
            'Agent sequence was concurrently reused with a different report payload.',
            409,
            'SEQUENCE_REUSED'
        );
    }

    return createJsonResponse({
        success: true,
        status: 'accepted',
        sequence,
        accepted_sources: normalizedSources.length,
        server_time: receivedAt,
    });
}

/**
 * Read-only preflight for a newly provisioned Agent.
 * Authenticates the one-time bearer token and verifies its enabled source bindings.
 * This endpoint never increments sequence numbers or writes traffic usage.
 */
export async function handleTrafficAgentHealth(request, env) {
    if (request.method !== 'GET') {
        return responseError('Method Not Allowed', 405, 'METHOD_NOT_ALLOWED');
    }

    const token = getBearerToken(request);
    if (!token) return responseError('Unauthorized', 401, 'UNAUTHORIZED');

    const agentId = new URL(request.url).searchParams.get('agent_id')?.trim() || '';
    if (!agentId || agentId.length > 100) {
        return responseError('Invalid agent_id.', 400, 'INVALID_AGENT');
    }

    let db;
    try {
        db = getTrafficDatabase(env);
    } catch (error) {
        return responseError('Traffic database is unavailable.', 503, 'D1_UNAVAILABLE');
    }

    try {
        const agent = await db
            .prepare('SELECT id, token_hash, enabled FROM traffic_agents WHERE id = ? LIMIT 1')
            .bind(agentId)
            .first();

        if (!agent || Number(agent.enabled) !== 1) {
            return responseError('Agent is unknown or disabled.', 401, 'AGENT_REVOKED');
        }

        const suppliedHash = await sha256Hex(token);
        if (!constantTimeEqual(suppliedHash, agent.token_hash)) {
            return responseError('Unauthorized', 401, 'UNAUTHORIZED');
        }

        const result = await db
            .prepare(
                `SELECT s.id
                 FROM traffic_sources s
                 INNER JOIN traffic_accounts a ON a.id = s.account_id AND a.enabled = 1
                 WHERE s.agent_id = ? AND s.enabled = 1
                 ORDER BY s.id`
            )
            .bind(agentId)
            .all();

        const enabledSourceIds = (result?.results || []).map((row) => row.id);
        if (enabledSourceIds.length === 0) {
            return responseError('Agent has no enabled traffic sources.', 403, 'SOURCE_NOT_ALLOWED');
        }

        return createJsonResponse(
            {
                success: true,
                status: 'ready',
                agent_id: agentId,
                enabled_source_ids: enabledSourceIds,
            },
            200,
            {
                'Cache-Control': 'no-store, no-cache, must-revalidate',
                'CDN-Cache-Control': 'no-store',
                Pragma: 'no-cache',
                Expires: '0',
            }
        );
    } catch (error) {
        console.error('[Traffic Agent] Health preflight failed:', error?.message || 'database error');
        return responseError('Agent preflight could not be completed.', 503, 'PREFLIGHT_UNAVAILABLE');
    }
}

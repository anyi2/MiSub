/**
 * Anyi traffic extension services.
 * Dedicated D1 tables keep this feature separate from MiSub's upstream JSON storage.
 */
export class TrafficServiceError extends Error {
    constructor(message, status = 500, code = 'TRAFFIC_ERROR') {
        super(message);
        this.name = 'TrafficServiceError';
        this.status = status;
        this.code = code;
    }
}

export function getTrafficDatabase(env) {
    const db = env?.MISUB_DB;
    if (!db || typeof db.prepare !== 'function' || typeof db.batch !== 'function') {
        throw new TrafficServiceError(
            'Traffic management requires the MISUB_DB D1 binding.',
            503,
            'D1_UNAVAILABLE'
        );
    }
    return db;
}

export function safeTrafficBytes(value, field = 'bytes') {
    const number = typeof value === 'number' ? value : Number(value);
    if (!Number.isSafeInteger(number) || number < 0) {
        throw new TrafficServiceError(
            `${field} must be a non-negative safe integer.`,
            400,
            'INVALID_BYTES'
        );
    }
    return number;
}

export function buildTrafficUserInfoHeader({
    uploadBytes = 0,
    downloadBytes = 0,
    totalBytes = 0,
    expire = 0,
} = {}) {
    const upload = safeTrafficBytes(uploadBytes, 'upload');
    const download = safeTrafficBytes(downloadBytes, 'download');
    const total = safeTrafficBytes(totalBytes, 'total');
    const expiry = safeTrafficBytes(expire, 'expire');
    if (upload === 0 && download === 0 && total === 0 && expiry === 0) return null;
    return `upload=${upload}; download=${download}; total=${total}; expire=${expiry}`;
}

/**
 * Apply live managed-traffic metadata after all format/template/cache headers
 * have been assembled. Managed counters are request-scoped and must never be
 * served from browser, proxy, or CDN caches.
 */
export function buildManagedTrafficResponseHeaders(
    headers = {},
    userInfoHeader = null,
    updateInterval = 24
) {
    const responseHeaders = new Headers(headers);

    if (userInfoHeader) {
        responseHeaders.set('Subscription-Userinfo', userInfoHeader);
        const parsedInterval = Number(updateInterval);
        const safeInterval =
            Number.isSafeInteger(parsedInterval) && parsedInterval > 0 ? parsedInterval : 24;
        responseHeaders.set('Profile-Update-Interval', String(safeInterval));
    }

    responseHeaders.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    responseHeaders.set('CDN-Cache-Control', 'no-store');
    responseHeaders.set('Pragma', 'no-cache');
    responseHeaders.set('Expires', '0');

    return responseHeaders;
}

/**
 * Convert the renderer's update interval (seconds) to the protocol header's
 * unit (hours). Round up so the client is not instructed to refresh sooner
 * than the configured renderer interval.
 */
export function getProfileUpdateIntervalHoursFromSeconds(updateIntervalSeconds) {
    const seconds =
        updateIntervalSeconds === undefined ||
        updateIntervalSeconds === null ||
        updateIntervalSeconds === '' ||
        updateIntervalSeconds === 0
            ? 86400
            : Number(updateIntervalSeconds);

    if (!Number.isSafeInteger(seconds) || seconds <= 0) return 24;
    return Math.max(1, Math.ceil(seconds / 3600));
}

export async function sha256Hex(value) {
    const bytes = new TextEncoder().encode(String(value));
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), (byte) =>
        byte.toString(16).padStart(2, '0')
    ).join('');
}

export function constantTimeEqual(left, right) {
    const a = String(left || '');
    const b = String(right || '');
    if (a.length !== b.length) return false;
    let mismatch = 0;
    for (let index = 0; index < a.length; index += 1) {
        mismatch |= a.charCodeAt(index) ^ b.charCodeAt(index);
    }
    return mismatch === 0;
}

export function createTrafficId(prefix) {
    return `${prefix}_${crypto.randomUUID().replace(/-/g, '')}`;
}

function safeDbInteger(value) {
    const number = Number(value ?? 0);
    return Number.isSafeInteger(number) && number >= 0 ? number : 0;
}

export async function getTrafficAccountForProfile(env, profileId) {
    if (!profileId) return null;
    const db = getTrafficDatabase(env);
    const account = await db
        .prepare(
            `SELECT id, profile_id, total_bytes, enabled
             FROM traffic_accounts WHERE profile_id = ? LIMIT 1`
        )
        .bind(profileId)
        .first();

    if (!account || Number(account.enabled) !== 1) return null;

    const totals = await db
        .prepare(
            `SELECT
                COALESCE(SUM(u.upload_bytes), 0) AS upload_bytes,
                COALESCE(SUM(u.download_bytes), 0) AS download_bytes,
                COUNT(u.source_id) AS reported_sources,
                MAX(u.reported_at) AS last_reported_at
             FROM traffic_sources s
             INNER JOIN traffic_agents a ON a.id = s.agent_id
             LEFT JOIN traffic_usage u
               ON u.agent_id = s.agent_id AND u.source_id = s.id
             WHERE s.account_id = ? AND s.enabled = 1`
        )
        .bind(account.id)
        .first();

    return {
        managed: true,
        accountId: account.id,
        profileId: account.profile_id,
        uploadBytes: safeDbInteger(totals?.upload_bytes),
        downloadBytes: safeDbInteger(totals?.download_bytes),
        totalBytes: safeDbInteger(account.total_bytes),
        reportedSources: safeDbInteger(totals?.reported_sources),
        lastReportedAt: totals?.last_reported_at || null,
    };
}

export async function getTrafficAccountDetails(env, profileId) {
    const db = getTrafficDatabase(env);
    const account = await db
        .prepare(
            `SELECT id, profile_id, total_bytes, enabled, created_at, updated_at
             FROM traffic_accounts WHERE profile_id = ? LIMIT 1`
        )
        .bind(profileId)
        .first();

    if (!account) return null;

    const result = await db
        .prepare(
            `SELECT
                s.id AS source_id,
                s.label AS source_label,
                s.enabled AS source_enabled,
                a.id AS agent_id,
                a.name AS agent_name,
                a.adapter_type,
                a.enabled AS agent_enabled,
                a.last_seen_at,
                u.upload_bytes,
                u.download_bytes,
                u.reported_at,
                u.sequence
             FROM traffic_sources s
             INNER JOIN traffic_agents a ON a.id = s.agent_id
             LEFT JOIN traffic_usage u
               ON u.agent_id = s.agent_id AND u.source_id = s.id
             WHERE s.account_id = ?
             ORDER BY a.name, s.label`
        )
        .bind(account.id)
        .all();

    const sources = (result?.results || []).map((row) => ({
        sourceId: row.source_id,
        sourceLabel: row.source_label,
        sourceEnabled: Number(row.source_enabled) === 1,
        agentId: row.agent_id,
        agentName: row.agent_name,
        adapterType: row.adapter_type,
        agentEnabled: Number(row.agent_enabled) === 1,
        lastSeenAt: row.last_seen_at || null,
        uploadBytes: row.upload_bytes == null ? null : safeDbInteger(row.upload_bytes),
        downloadBytes: row.download_bytes == null ? null : safeDbInteger(row.download_bytes),
        reportedAt: row.reported_at || null,
        sequence: row.sequence == null ? null : safeDbInteger(row.sequence),
    }));

    // Revoking an Agent disables future reports but does not erase its last trusted usage.
    const includedSources = sources.filter((source) => source.sourceEnabled);
    const reportedSources = includedSources.filter((source) => source.reportedAt);
    const activeSources = includedSources.filter((source) => source.agentEnabled);
    const uploadBytes = reportedSources.reduce((sum, source) => sum + (source.uploadBytes || 0), 0);
    const downloadBytes = reportedSources.reduce((sum, source) => sum + (source.downloadBytes || 0), 0);
    const lastSeenAt =
        activeSources
            .map((source) => source.lastSeenAt)
            .filter(Boolean)
            .sort()
            .at(-1) || null;

    return {
        id: account.id,
        profileId: account.profile_id,
        totalBytes: safeDbInteger(account.total_bytes),
        enabled: Number(account.enabled) === 1,
        uploadBytes,
        downloadBytes,
        usedBytes: uploadBytes + downloadBytes,
        remainingBytes:
            account.total_bytes > 0
                ? Math.max(0, safeDbInteger(account.total_bytes) - uploadBytes - downloadBytes)
                : null,
        reportedSources: reportedSources.length,
        sourceCount: includedSources.length,
        agentCount: new Set(activeSources.map((source) => source.agentId)).size,
        lastSeenAt,
        sources,
        createdAt: account.created_at,
        updatedAt: account.updated_at,
    };
}

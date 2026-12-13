import { describe, expect, it } from 'vitest';
import {
    buildManagedTrafficResponseHeaders,
    getProfileUpdateIntervalHoursFromSeconds,
    buildTrafficUserInfoHeader,
    safeTrafficBytes,
    constantTimeEqual,
} from '../../functions/services/traffic-service.js';

describe('Anyi traffic service helpers', () => {
    it('emits expiry-only UserInfo when quota is unlimited', () => {
        expect(
            buildTrafficUserInfoHeader({
                uploadBytes: 10,
                downloadBytes: 20,
                totalBytes: 0,
                expire: 1798732800,
            })
        ).toBe('upload=10; download=20; total=0; expire=1798732800');
    });

    it('emits quota UserInfo when expiry is not configured', () => {
        expect(
            buildTrafficUserInfoHeader({
                uploadBytes: 10,
                downloadBytes: 20,
                totalBytes: 100,
                expire: 0,
            })
        ).toBe('upload=10; download=20; total=100; expire=0');
    });

    it('emits usage-only UserInfo for unlimited accounts', () => {
        expect(
            buildTrafficUserInfoHeader({
                uploadBytes: 10,
                downloadBytes: 20,
                totalBytes: 0,
                expire: 0,
            })
        ).toBe('upload=10; download=20; total=0; expire=0');
    });

    it('omits UserInfo only when usage, quota, and expiry are all unset', () => {
        expect(buildTrafficUserInfoHeader()).toBeNull();
    });

    it('rejects negative and unsafe counters', () => {
        expect(() => safeTrafficBytes(-1)).toThrow();
        expect(() => safeTrafficBytes(Number.MAX_SAFE_INTEGER + 1)).toThrow();
    });

    it('compares bearer hashes without early character exit', () => {
        expect(constantTimeEqual('aabbcc', 'aabbcc')).toBe(true);
        expect(constantTimeEqual('aabbcc', 'aabbcd')).toBe(false);
        expect(constantTimeEqual('short', 'longer')).toBe(false);
    });
});

describe('managed subscription response headers', () => {
    it('emits the standard UserInfo fields with semicolon-space separators', () => {
        const headers = buildManagedTrafficResponseHeaders(
            {},
            'upload=123; download=456; total=1024; expire=1798732800',
            6
        );

        expect(headers.get('Subscription-Userinfo')).toBe(
            'upload=123; download=456; total=1024; expire=1798732800'
        );
        expect(headers.get('Profile-Update-Interval')).toBe('6');
    });

    it('prevents browser, proxy, and CDN caching of managed traffic responses', () => {
        const headers = buildManagedTrafficResponseHeaders(
            { 'Content-Type': 'text/plain', 'Cache-Control': 'public, max-age=3600' },
            'upload=1; download=2; total=3; expire=0',
            24
        );

        expect(headers.get('Cache-Control')).toBe('no-store, no-cache, must-revalidate');
        expect(headers.get('CDN-Cache-Control')).toBe('no-store');
        expect(headers.get('Pragma')).toBe('no-cache');
        expect(headers.get('Expires')).toBe('0');
        expect(headers.get('Content-Type')).toBe('text/plain');
    });

    it('uses a safe 24-hour refresh interval for invalid settings', () => {
        for (const interval of [0, -1, 'invalid', 1.5, Number.MAX_SAFE_INTEGER + 1]) {
            const headers = buildManagedTrafficResponseHeaders({}, 'upload=1; download=2; total=3; expire=0', interval);
            expect(headers.get('Profile-Update-Interval')).toBe('24');
        }
    });

    it('still applies no-store when the managed account has no visible UserInfo values', () => {
        const headers = buildManagedTrafficResponseHeaders({}, null, 24);

        expect(headers.has('Subscription-Userinfo')).toBe(false);
        expect(headers.has('Profile-Update-Interval')).toBe(false);
        expect(headers.get('Cache-Control')).toBe('no-store, no-cache, must-revalidate');
        expect(headers.get('CDN-Cache-Control')).toBe('no-store');
    });
});

describe('Profile-Update-Interval unit conversion', () => {
    it('converts renderer seconds to whole protocol hours', () => {
        expect(getProfileUpdateIntervalHoursFromSeconds(86400)).toBe(24);
        expect(getProfileUpdateIntervalHoursFromSeconds(21600)).toBe(6);
        expect(getProfileUpdateIntervalHoursFromSeconds(3600)).toBe(1);
        expect(getProfileUpdateIntervalHoursFromSeconds(5400)).toBe(2);
    });

    it('uses the 24-hour default for unset, zero, or invalid intervals', () => {
        for (const interval of [undefined, null, '', 0, 'invalid', -1, 1.5]) {
            expect(getProfileUpdateIntervalHoursFromSeconds(interval)).toBe(24);
        }
    });
});
